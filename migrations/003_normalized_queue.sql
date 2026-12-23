-- Normalized durable queue with transactional claims and expiring worker leases.
create extension if not exists pgcrypto;

create table if not exists public.orchestration_agents (
  id text primary key,
  role text not null,
  skills text[] not null default '{}',
  status text not null default 'active' check (status in ('active','paused','disabled')),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create table if not exists public.orchestration_tasks (
  id text primary key,
  skill text not null,
  input jsonb not null default '{}'::jsonb,
  depends_on text[] not null default '{}',
  priority integer not null default 0,
  status text not null default 'queued' check (status in ('queued','running','completed','failed','blocked')),
  attempts integer not null default 0 check (attempts >= 0),
  max_attempts integer not null default 2 check (max_attempts between 1 and 10),
  result jsonb,
  error text,
  idempotency_key text unique,
  lease_owner text,
  lease_token uuid,
  lease_expires_at timestamptz,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  completed_at timestamptz
);
create index if not exists orchestration_tasks_claim_idx
  on public.orchestration_tasks (priority desc, created_at asc)
  where status = 'queued';
create index if not exists orchestration_tasks_expired_lease_idx
  on public.orchestration_tasks (lease_expires_at)
  where status = 'running';
create index if not exists orchestration_tasks_status_idx on public.orchestration_tasks(status);

create table if not exists public.orchestration_events (
  id bigint generated always as identity primary key,
  task_id text references public.orchestration_tasks(id) on delete set null,
  worker_id text,
  event_type text not null,
  payload jsonb not null default '{}'::jsonb,
  created_at timestamptz not null default now()
);
create index if not exists orchestration_events_created_idx on public.orchestration_events(created_at desc);

alter table public.orchestration_agents enable row level security;
alter table public.orchestration_tasks enable row level security;
alter table public.orchestration_events enable row level security;
revoke all on public.orchestration_agents, public.orchestration_tasks, public.orchestration_events from anon, authenticated;
grant all on public.orchestration_agents, public.orchestration_tasks, public.orchestration_events to service_role;
grant usage, select on sequence public.orchestration_events_id_seq to service_role;

create or replace function public.claim_orchestration_task(p_worker_id text, p_lease_seconds integer default 60)
returns setof public.orchestration_tasks
language plpgsql
security definer
set search_path = public
as $$
declare claimed public.orchestration_tasks;
begin
  if p_worker_id is null or length(trim(p_worker_id)) = 0 or length(p_worker_id) > 120 then
    raise exception 'worker_id must be 1-120 characters';
  end if;
  if p_lease_seconds < 15 or p_lease_seconds > 900 then
    raise exception 'lease_seconds must be between 15 and 900';
  end if;
  update public.orchestration_tasks task
  set status='failed', error='Worker lease expired after maximum attempts.', lease_owner=null, lease_token=null, lease_expires_at=null, updated_at=now()
  where task.status='running' and task.lease_expires_at < now() and task.attempts >= task.max_attempts;
  update public.orchestration_tasks task
  set status='blocked', error='A required dependency is missing or did not complete.', updated_at=now()
  where task.status='queued' and exists (
    select 1 from unnest(task.depends_on) as deps(dependency_id)
    left join public.orchestration_tasks dependency on dependency.id=deps.dependency_id
    where dependency.id is null or dependency.status in ('failed','blocked')
  );
  with candidate as (
    select id from public.orchestration_tasks
    where (status = 'queued' or (status = 'running' and lease_expires_at < now()))
      and attempts < max_attempts
      and exists (select 1 from public.orchestration_agents worker where worker.id=p_worker_id and worker.status='active' and skill=any(worker.skills))
      and not exists (
        select 1 from unnest(orchestration_tasks.depends_on) as deps(dependency_id)
        left join public.orchestration_tasks dependency on dependency.id = deps.dependency_id
        where dependency.id is null or dependency.status <> 'completed'
      )
    order by priority desc, created_at asc
    for update skip locked
    limit 1
  )
  update public.orchestration_tasks task
  set status='running', attempts=task.attempts+1, lease_owner=p_worker_id,
      lease_token=gen_random_uuid(), lease_expires_at=now() + make_interval(secs => p_lease_seconds),
      updated_at=now(), error=null
  from candidate where task.id=candidate.id
  returning task.* into claimed;
  if claimed.id is not null then
    insert into public.orchestration_events(task_id,worker_id,event_type,payload)
    values (claimed.id,p_worker_id,'task.claimed',jsonb_build_object('attempt',claimed.attempts,'lease_expires_at',claimed.lease_expires_at));
    return next claimed;
  end if;
  return;
end;
$$;

create or replace function public.complete_orchestration_task(p_task_id text, p_worker_id text, p_lease_token uuid, p_result jsonb)
returns setof public.orchestration_tasks
language plpgsql
security definer
set search_path = public
as $$
declare updated public.orchestration_tasks;
begin
  update public.orchestration_tasks
  set status='completed', result=p_result, error=null, lease_owner=null, lease_token=null,
      lease_expires_at=null, completed_at=now(), updated_at=now()
  where id=p_task_id and status='running' and lease_owner=p_worker_id and lease_token=p_lease_token
    and lease_expires_at > now();
  if not found then return; end if;
  select * into updated from public.orchestration_tasks where id=p_task_id;
  insert into public.orchestration_events(task_id,worker_id,event_type,payload)
  values (p_task_id,p_worker_id,'task.completed','{}'::jsonb);
  return next updated;
end;
$$;

create or replace function public.fail_orchestration_task(p_task_id text, p_worker_id text, p_lease_token uuid, p_error text)
returns setof public.orchestration_tasks
language plpgsql
security definer
set search_path = public
as $$
declare updated public.orchestration_tasks;
begin
  update public.orchestration_tasks
  set status=case when attempts < max_attempts then 'queued' else 'failed' end,
      error=left(coalesce(p_error,'Worker failed'),2000), lease_owner=null, lease_token=null,
      lease_expires_at=null, updated_at=now()
  where id=p_task_id and status='running' and lease_owner=p_worker_id and lease_token=p_lease_token
    and lease_expires_at > now();
  if not found then return; end if;
  select * into updated from public.orchestration_tasks where id=p_task_id;
  insert into public.orchestration_events(task_id,worker_id,event_type,payload)
  values (p_task_id,p_worker_id,'task.failed',jsonb_build_object('error',updated.error,'retrying',updated.status='queued'));
  return next updated;
end;
$$;

revoke all on function public.claim_orchestration_task(text,integer) from public, anon, authenticated;
revoke all on function public.complete_orchestration_task(text,text,uuid,jsonb) from public, anon, authenticated;
revoke all on function public.fail_orchestration_task(text,text,uuid,text) from public, anon, authenticated;
grant execute on function public.claim_orchestration_task(text,integer) to service_role;
grant execute on function public.complete_orchestration_task(text,text,uuid,jsonb) to service_role;
grant execute on function public.fail_orchestration_task(text,text,uuid,text) to service_role;

create or replace function public.renew_orchestration_task_lease(p_task_id text, p_worker_id text, p_lease_token uuid, p_lease_seconds integer default 60)
returns setof public.orchestration_tasks language plpgsql security definer set search_path = public as $$
declare updated public.orchestration_tasks;
begin
  if p_lease_seconds < 15 or p_lease_seconds > 900 then raise exception 'lease_seconds must be between 15 and 900'; end if;
  update public.orchestration_tasks set lease_expires_at=now()+make_interval(secs=>p_lease_seconds), updated_at=now()
  where id=p_task_id and status='running' and lease_owner=p_worker_id and lease_token=p_lease_token and lease_expires_at > now();
  if not found then return; end if;
  select * into updated from public.orchestration_tasks where id=p_task_id;
  insert into public.orchestration_events(task_id,worker_id,event_type,payload) values (p_task_id,p_worker_id,'task.lease_renewed',jsonb_build_object('lease_expires_at',updated.lease_expires_at));
  return next updated;
end; $$;
revoke all on function public.renew_orchestration_task_lease(text,text,uuid,integer) from public, anon, authenticated;
grant execute on function public.renew_orchestration_task_lease(text,text,uuid,integer) to service_role;

create or replace function public.log_orchestration_task_enqueue()
returns trigger language plpgsql security definer set search_path=public as $$
begin
  insert into public.orchestration_events(task_id,event_type,payload)
  values (new.id,'task.queued',jsonb_build_object('skill',new.skill,'depends_on',new.depends_on,'priority',new.priority));
  return new;
end; $$;
drop trigger if exists orchestration_task_enqueue_event on public.orchestration_tasks;
create trigger orchestration_task_enqueue_event after insert on public.orchestration_tasks
for each row execute function public.log_orchestration_task_enqueue();
revoke all on function public.log_orchestration_task_enqueue() from public, anon, authenticated;
