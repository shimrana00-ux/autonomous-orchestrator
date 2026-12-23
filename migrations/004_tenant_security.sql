-- Tenant-scoped data boundaries for API credentials and worker queues.
alter table public.content_memory add column if not exists tenant_id text not null default 'eleanor-ridge';
alter table public.orchestration_agents add column if not exists tenant_id text not null default 'eleanor-ridge';
alter table public.orchestration_tasks add column if not exists tenant_id text not null default 'eleanor-ridge';
alter table public.orchestration_events add column if not exists tenant_id text not null default 'eleanor-ridge';

alter table public.orchestration_agents drop constraint if exists orchestration_agents_pkey;
alter table public.orchestration_agents add constraint orchestration_agents_pkey primary key(tenant_id,id);
alter table public.orchestration_events drop constraint if exists orchestration_events_task_id_fkey;
alter table public.orchestration_tasks drop constraint if exists orchestration_tasks_pkey;
alter table public.orchestration_tasks add constraint orchestration_tasks_pkey primary key(tenant_id,id);
alter table public.orchestration_events add constraint orchestration_events_tenant_task_fkey
 foreign key(tenant_id,task_id) references public.orchestration_tasks(tenant_id,id) on delete cascade;
alter table public.orchestration_tasks drop constraint if exists orchestration_tasks_idempotency_key_key;
drop index if exists public.orchestration_tasks_tenant_idempotency_idx;
alter table public.orchestration_tasks add constraint orchestration_tasks_tenant_idempotency_key unique(tenant_id,idempotency_key);

create or replace function public.log_orchestration_task_enqueue()
returns trigger language plpgsql security definer set search_path=public as $
begin
 insert into public.orchestration_events(task_id,tenant_id,event_type,payload)
 values(new.id,new.tenant_id,'task.queued',jsonb_build_object('skill',new.skill,'depends_on',new.depends_on,'priority',new.priority));
 return new;
end; $;
drop trigger if exists orchestration_task_enqueue_event on public.orchestration_tasks;
create trigger orchestration_task_enqueue_event after insert on public.orchestration_tasks
 for each row execute function public.log_orchestration_task_enqueue();
revoke all on function public.log_orchestration_task_enqueue() from public,anon,authenticated;

create index if not exists content_memory_tenant_brand_idx on public.content_memory(tenant_id,brand,published_at desc);
create index if not exists orchestration_agents_tenant_idx on public.orchestration_agents(tenant_id,created_at);
create index if not exists orchestration_tasks_tenant_claim_idx on public.orchestration_tasks(tenant_id,priority desc,created_at) where status='queued';
create index if not exists orchestration_events_tenant_created_idx on public.orchestration_events(tenant_id,created_at desc);

alter table public.orchestration_tasks drop constraint if exists orchestration_tasks_idempotency_key_key;
create unique index if not exists orchestration_tasks_tenant_idempotency_idx on public.orchestration_tasks(tenant_id,idempotency_key) where idempotency_key is not null;

create or replace function public.search_content_memory_for_tenant(
  query_embedding vector(1536), filter_tenant_id text, filter_brand text,
  filter_pillar text default null, since_at timestamptz default null, match_count int default 5
)
returns table(id uuid,brand text,title text,summary text,pillar text,tags text[],status text,published_at timestamptz,similarity float)
language sql stable security invoker set search_path=public
as $$
 select m.id,m.brand,m.title,m.summary,m.pillar,m.tags,m.status,m.published_at,
        1-(m.embedding <=> query_embedding) as similarity
 from public.content_memory m
 where m.tenant_id=filter_tenant_id and m.brand=filter_brand and m.status='published'
   and (filter_pillar is null or m.pillar=filter_pillar)
   and (since_at is null or m.published_at>=since_at)
 order by m.embedding <=> query_embedding limit greatest(1,least(match_count,50));
$$;
revoke all on function public.search_content_memory_for_tenant(vector,text,text,text,timestamptz,int) from public,anon,authenticated;
grant execute on function public.search_content_memory_for_tenant(vector,text,text,text,timestamptz,int) to service_role;

create or replace function public.claim_orchestration_task_for_tenant(p_tenant_id text,p_worker_id text,p_lease_seconds integer default 60)
returns setof public.orchestration_tasks language plpgsql security definer set search_path=public as $$
declare claimed public.orchestration_tasks;
begin
 if p_tenant_id is null or length(trim(p_tenant_id))<2 or length(p_tenant_id)>80 then raise exception 'invalid tenant'; end if;
 if p_worker_id is null or length(trim(p_worker_id))=0 or length(p_worker_id)>120 then raise exception 'invalid worker'; end if;
 if p_lease_seconds<15 or p_lease_seconds>900 then raise exception 'invalid lease duration'; end if;
 update public.orchestration_tasks t set status='failed',error='Worker lease expired after maximum attempts.',lease_owner=null,lease_token=null,lease_expires_at=null,updated_at=now()
 where t.tenant_id=p_tenant_id and t.status='running' and t.lease_expires_at<now() and t.attempts>=t.max_attempts;
 update public.orchestration_tasks t set status='blocked',error='A required dependency is missing or did not complete.',updated_at=now()
 where t.tenant_id=p_tenant_id and t.status='queued' and exists(
  select 1 from unnest(t.depends_on) d(dependency_id)
  left join public.orchestration_tasks dep on dep.id=d.dependency_id and dep.tenant_id=p_tenant_id
  where dep.id is null or dep.status in ('failed','blocked'));
 with candidate as (
  select t.id from public.orchestration_tasks t
  where t.tenant_id=p_tenant_id and (t.status='queued' or (t.status='running' and t.lease_expires_at<now()))
    and t.attempts<t.max_attempts
    and exists(select 1 from public.orchestration_agents a where a.tenant_id=p_tenant_id and a.id=p_worker_id and a.status='active' and t.skill=any(a.skills))
    and not exists(select 1 from unnest(t.depends_on) d(dependency_id)
      left join public.orchestration_tasks dep on dep.id=d.dependency_id and dep.tenant_id=p_tenant_id
      where dep.id is null or dep.status<>'completed')
  order by t.priority desc,t.created_at asc for update skip locked limit 1
 )
 update public.orchestration_tasks t set status='running',attempts=t.attempts+1,lease_owner=p_worker_id,
  lease_token=gen_random_uuid(),lease_expires_at=now()+make_interval(secs=>p_lease_seconds),updated_at=now(),error=null
 from candidate c where t.id=c.id and t.tenant_id=p_tenant_id returning t.* into claimed;
 if claimed.id is not null then
  insert into public.orchestration_events(task_id,tenant_id,worker_id,event_type,payload)
  values(claimed.id,p_tenant_id,p_worker_id,'task.claimed',jsonb_build_object('attempt',claimed.attempts,'lease_expires_at',claimed.lease_expires_at));
  return next claimed;
 end if;
 return;
end; $$;

create or replace function public.complete_orchestration_task_for_tenant(p_tenant_id text,p_task_id text,p_worker_id text,p_lease_token uuid,p_result jsonb)
returns setof public.orchestration_tasks language plpgsql security definer set search_path=public as $$
declare updated public.orchestration_tasks;
begin
 update public.orchestration_tasks set status='completed',result=p_result,error=null,lease_owner=null,lease_token=null,lease_expires_at=null,completed_at=now(),updated_at=now()
 where tenant_id=p_tenant_id and id=p_task_id and status='running' and lease_owner=p_worker_id and lease_token=p_lease_token and lease_expires_at>now();
 if not found then return; end if;
 select * into updated from public.orchestration_tasks where tenant_id=p_tenant_id and id=p_task_id;
 insert into public.orchestration_events(task_id,tenant_id,worker_id,event_type,payload) values(p_task_id,p_tenant_id,p_worker_id,'task.completed','{}'::jsonb);
 return next updated;
end; $$;

create or replace function public.fail_orchestration_task_for_tenant(p_tenant_id text,p_task_id text,p_worker_id text,p_lease_token uuid,p_error text)
returns setof public.orchestration_tasks language plpgsql security definer set search_path=public as $$
declare updated public.orchestration_tasks;
begin
 update public.orchestration_tasks set status=case when attempts<max_attempts then 'queued' else 'failed' end,
 error=left(coalesce(p_error,'Worker failed'),2000),lease_owner=null,lease_token=null,lease_expires_at=null,updated_at=now()
 where tenant_id=p_tenant_id and id=p_task_id and status='running' and lease_owner=p_worker_id and lease_token=p_lease_token and lease_expires_at>now();
 if not found then return; end if;
 select * into updated from public.orchestration_tasks where tenant_id=p_tenant_id and id=p_task_id;
 insert into public.orchestration_events(task_id,tenant_id,worker_id,event_type,payload)
 values(p_task_id,p_tenant_id,p_worker_id,'task.failed',jsonb_build_object('error',updated.error,'retrying',updated.status='queued'));
 return next updated;
end; $$;

create or replace function public.renew_orchestration_task_lease_for_tenant(p_tenant_id text,p_task_id text,p_worker_id text,p_lease_token uuid,p_lease_seconds integer default 60)
returns setof public.orchestration_tasks language plpgsql security definer set search_path=public as $$
declare updated public.orchestration_tasks;
begin
 if p_lease_seconds<15 or p_lease_seconds>900 then raise exception 'invalid lease duration'; end if;
 update public.orchestration_tasks set lease_expires_at=now()+make_interval(secs=>p_lease_seconds),updated_at=now()
 where tenant_id=p_tenant_id and id=p_task_id and status='running' and lease_owner=p_worker_id and lease_token=p_lease_token and lease_expires_at>now();
 if not found then return; end if;
 select * into updated from public.orchestration_tasks where tenant_id=p_tenant_id and id=p_task_id;
 insert into public.orchestration_events(task_id,tenant_id,worker_id,event_type,payload)
 values(p_task_id,p_tenant_id,p_worker_id,'task.lease_renewed',jsonb_build_object('lease_expires_at',updated.lease_expires_at));
 return next updated;
end; $$;

revoke all on function public.claim_orchestration_task_for_tenant(text,text,integer) from public,anon,authenticated;
revoke all on function public.complete_orchestration_task_for_tenant(text,text,text,uuid,jsonb) from public,anon,authenticated;
revoke all on function public.fail_orchestration_task_for_tenant(text,text,text,uuid,text) from public,anon,authenticated;
revoke all on function public.renew_orchestration_task_lease_for_tenant(text,text,text,uuid,integer) from public,anon,authenticated;
grant execute on function public.claim_orchestration_task_for_tenant(text,text,integer) to service_role;
grant execute on function public.complete_orchestration_task_for_tenant(text,text,text,uuid,jsonb) to service_role;
grant execute on function public.fail_orchestration_task_for_tenant(text,text,text,uuid,text) to service_role;
grant execute on function public.renew_orchestration_task_lease_for_tenant(text,text,text,uuid,integer) to service_role;

create table if not exists public.security_audit_events (
 id uuid primary key default gen_random_uuid(),
 tenant_id text,
 action text not null,
 method text not null,
 path text not null,
 details jsonb not null default '{}'::jsonb,
 created_at timestamptz not null default now()
);
create index if not exists security_audit_tenant_created_idx on public.security_audit_events(tenant_id,created_at desc);
alter table public.security_audit_events enable row level security;
revoke all on public.security_audit_events from public,anon,authenticated;
grant all on public.security_audit_events to service_role;
