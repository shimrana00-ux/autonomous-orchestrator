-- Self-healing queue: durable retry scheduling, dead-letter retention and worker circuit-breaker policy.
alter table public.orchestration_tasks
  add column if not exists retry_at timestamptz,
  add column if not exists failure_class text,
  add column if not exists dead_lettered_at timestamptz;

create index if not exists orchestration_tasks_retry_ready_idx
  on public.orchestration_tasks(tenant_id,retry_at,priority desc,created_at)
  where status='queued';

create table if not exists public.orchestration_dead_letters (
  id bigint generated always as identity primary key,
  tenant_id text not null,
  task_id text not null,
  skill text not null,
  input jsonb not null default '{}'::jsonb,
  attempts integer not null,
  max_attempts integer not null,
  failure_class text,
  error text,
  original_created_at timestamptz not null,
  dead_lettered_at timestamptz not null default now(),
  unique(tenant_id,task_id)
);
create index if not exists orchestration_dead_letters_tenant_date_idx
  on public.orchestration_dead_letters(tenant_id,dead_lettered_at desc);
alter table public.orchestration_dead_letters enable row level security;
revoke all on public.orchestration_dead_letters from public,anon,authenticated;
grant all on public.orchestration_dead_letters to service_role;
grant usage,select on sequence public.orchestration_dead_letters_id_seq to service_role;

-- Claim-time lease recovery is bounded and schedules retries durably for all replicas.
create or replace function public.claim_orchestration_task_for_tenant(
 p_tenant_id text,p_worker_id text,p_lease_seconds integer default 60
) returns setof public.orchestration_tasks
language plpgsql security definer set search_path=public as $$
declare claimed public.orchestration_tasks; expired record;
begin
 if p_tenant_id is null or length(trim(p_tenant_id))<2 or length(p_tenant_id)>80 then raise exception 'invalid tenant'; end if;
 if p_worker_id is null or length(trim(p_worker_id))=0 or length(p_worker_id)>120 then raise exception 'invalid worker'; end if;
 if p_lease_seconds<15 or p_lease_seconds>900 then raise exception 'invalid lease duration'; end if;

 for expired in
  select t.* from public.orchestration_tasks t
  where t.tenant_id=p_tenant_id and t.status='running' and t.lease_expires_at<now()
  order by t.lease_expires_at asc for update skip locked limit 100
 loop
  if expired.attempts>=expired.max_attempts then
   update public.orchestration_tasks set status='failed',error='Worker lease expired after maximum attempts.',
    failure_class='lease_expired',dead_lettered_at=now(),lease_owner=null,lease_token=null,lease_expires_at=null,updated_at=now()
   where tenant_id=p_tenant_id and id=expired.id;
   insert into public.orchestration_dead_letters(tenant_id,task_id,skill,input,attempts,max_attempts,failure_class,error,original_created_at)
   values(p_tenant_id,expired.id,expired.skill,expired.input,expired.attempts,expired.max_attempts,'lease_expired','Worker lease expired after maximum attempts.',expired.created_at)
   on conflict(tenant_id,task_id) do nothing;
   insert into public.orchestration_events(task_id,tenant_id,worker_id,event_type,payload)
   values(expired.id,p_tenant_id,p_worker_id,'task.dead_lettered',jsonb_build_object('reason','lease_expired','attempts',expired.attempts));
  else
   update public.orchestration_tasks set status='queued',
    retry_at=now()+make_interval(secs=>least(3600,5*power(2,greatest(0,attempts-1))::integer)),
    failure_class='lease_expired',error='Worker lease expired; retry scheduled.',
    lease_owner=null,lease_token=null,lease_expires_at=null,updated_at=now()
   where tenant_id=p_tenant_id and id=expired.id;
   insert into public.orchestration_events(task_id,tenant_id,worker_id,event_type,payload)
   values(expired.id,p_tenant_id,p_worker_id,'task.retry_scheduled',jsonb_build_object('reason','lease_expired','attempt',expired.attempts));
  end if;
 end loop;

 update public.orchestration_tasks t set status='blocked',error='A required dependency is missing or did not complete.',updated_at=now()
 where t.tenant_id=p_tenant_id and t.status='queued' and exists(
  select 1 from unnest(t.depends_on) d(dependency_id)
  left join public.orchestration_tasks dep on dep.id=d.dependency_id and dep.tenant_id=p_tenant_id
  where dep.id is null or dep.status in ('failed','blocked'));

 with candidate as (
  select t.id from public.orchestration_tasks t
  where t.tenant_id=p_tenant_id and t.status='queued' and (t.retry_at is null or t.retry_at<=now())
   and t.attempts<t.max_attempts
   and exists(select 1 from public.orchestration_agents a where a.tenant_id=p_tenant_id and a.id=p_worker_id and a.status='active' and t.skill=any(a.skills))
   and not exists(select 1 from unnest(t.depends_on) d(dependency_id)
    left join public.orchestration_tasks dep on dep.id=d.dependency_id and dep.tenant_id=p_tenant_id
    where dep.id is null or dep.status<>'completed')
  order by t.priority desc,t.created_at asc for update skip locked limit 1
 )
 update public.orchestration_tasks t set status='running',attempts=t.attempts+1,lease_owner=p_worker_id,
  lease_token=gen_random_uuid(),lease_expires_at=now()+make_interval(secs=>p_lease_seconds),
  retry_at=null,updated_at=now(),error=null,failure_class=null
 from candidate c where t.id=c.id and t.tenant_id=p_tenant_id returning t.* into claimed;
 if claimed.id is not null then
  insert into public.orchestration_events(task_id,tenant_id,worker_id,event_type,payload)
  values(claimed.id,p_tenant_id,p_worker_id,'task.claimed',jsonb_build_object('attempt',claimed.attempts,'lease_expires_at',claimed.lease_expires_at));
  return next claimed;
 end if;
 return;
end; $$;

drop function if exists public.fail_orchestration_task_for_tenant(text,text,text,uuid,text);
create or replace function public.fail_orchestration_task_for_tenant(
 p_tenant_id text,p_task_id text,p_worker_id text,p_lease_token uuid,p_error text,p_failure_class text default 'execution'
) returns setof public.orchestration_tasks
language plpgsql security definer set search_path=public as $$
declare updated public.orchestration_tasks;
begin
 update public.orchestration_tasks set
  status=case when attempts<max_attempts and coalesce(p_failure_class,'execution') not in ('permanent','unsupported_skill') then 'queued' else 'failed' end,
  error=left(coalesce(p_error,'Worker failed'),2000),
  failure_class=left(coalesce(nullif(p_failure_class,''),'execution'),64),
  retry_at=case when attempts<max_attempts and coalesce(p_failure_class,'execution') not in ('permanent','unsupported_skill') then now()+make_interval(secs=>least(3600,5*power(2,greatest(0,attempts-1))::integer)+floor(random()*greatest(1,least(10,5*power(2,greatest(0,attempts-1))::integer)))::integer) else null end,
  dead_lettered_at=case when attempts>=max_attempts or coalesce(p_failure_class,'execution') in ('permanent','unsupported_skill') then now() else null end,
  lease_owner=null,lease_token=null,lease_expires_at=null,updated_at=now()
 where tenant_id=p_tenant_id and id=p_task_id and status='running' and lease_owner=p_worker_id and lease_token=p_lease_token and lease_expires_at>now();
 if not found then return; end if;
 select * into updated from public.orchestration_tasks where tenant_id=p_tenant_id and id=p_task_id;
 if updated.status='failed' then
  insert into public.orchestration_dead_letters(tenant_id,task_id,skill,input,attempts,max_attempts,failure_class,error,original_created_at)
  values(updated.tenant_id,updated.id,updated.skill,updated.input,updated.attempts,updated.max_attempts,updated.failure_class,updated.error,updated.created_at)
  on conflict(tenant_id,task_id) do nothing;
 end if;
 insert into public.orchestration_events(task_id,tenant_id,worker_id,event_type,payload)
 values(p_task_id,p_tenant_id,p_worker_id,
  case when updated.status='failed' then 'task.dead_lettered' else 'task.retry_scheduled' end,
  jsonb_build_object('error',updated.error,'failure_class',updated.failure_class,'retrying',updated.status='queued','retry_at',updated.retry_at,'attempts',updated.attempts));
 return next updated;
end; $$;

revoke all on function public.claim_orchestration_task_for_tenant(text,text,integer) from public,anon,authenticated;
revoke all on function public.fail_orchestration_task_for_tenant(text,text,text,uuid,text,text) from public,anon,authenticated;
grant execute on function public.claim_orchestration_task_for_tenant(text,text,integer) to service_role;
grant execute on function public.fail_orchestration_task_for_tenant(text,text,text,uuid,text,text) to service_role;
