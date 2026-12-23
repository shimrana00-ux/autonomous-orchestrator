-- Distributed, tenant-scoped circuit breakers shared by every worker replica.
create table if not exists public.orchestration_circuit_breakers (
 tenant_id text not null,
 skill text not null,
 state text not null default 'closed' check (state in ('closed','open','half-open')),
 consecutive_failures integer not null default 0 check (consecutive_failures>=0),
 failure_threshold integer not null default 5 check (failure_threshold between 1 and 100),
 reset_timeout_ms integer not null default 30000 check (reset_timeout_ms between 1000 and 3600000),
 opened_at timestamptz,
 probe_token uuid,
 probe_owner text,
 probe_expires_at timestamptz,
 last_failure_at timestamptz,
 last_success_at timestamptz,
 updated_at timestamptz not null default now(),
 primary key(tenant_id,skill)
);
create index if not exists orchestration_circuit_breakers_state_idx
 on public.orchestration_circuit_breakers(tenant_id,state,updated_at);
alter table public.orchestration_circuit_breakers enable row level security;
revoke all on public.orchestration_circuit_breakers from public,anon,authenticated;
grant all on public.orchestration_circuit_breakers to service_role;

create or replace function public.acquire_orchestration_circuit_permit(
 p_tenant_id text,p_skill text,p_worker_id text,p_failure_threshold integer default 5,
 p_reset_timeout_ms integer default 30000,p_probe_lease_seconds integer default 120
) returns table(allowed boolean,state text,failures integer,retry_at timestamptz,probe_token uuid)
language plpgsql security definer set search_path=public as $$
declare b public.orchestration_circuit_breakers; now_at timestamptz:=clock_timestamp();
begin
 if p_tenant_id is null or length(trim(p_tenant_id))<2 or length(p_tenant_id)>80
  or p_skill is null or length(trim(p_skill))<1 or length(p_skill)>120
  or p_worker_id is null or length(trim(p_worker_id))<1 or length(p_worker_id)>120
  or p_failure_threshold<1 or p_failure_threshold>100
  or p_reset_timeout_ms<1000 or p_reset_timeout_ms>3600000
  or p_probe_lease_seconds<15 or p_probe_lease_seconds>900 then raise exception 'invalid circuit permit request'; end if;
 insert into public.orchestration_circuit_breakers(tenant_id,skill,failure_threshold,reset_timeout_ms)
 values(p_tenant_id,p_skill,p_failure_threshold,p_reset_timeout_ms)
 on conflict(tenant_id,skill) do nothing;
 select * into b from public.orchestration_circuit_breakers
 where tenant_id=p_tenant_id and skill=p_skill for update;
 update public.orchestration_circuit_breakers set failure_threshold=p_failure_threshold,reset_timeout_ms=p_reset_timeout_ms
 where tenant_id=p_tenant_id and skill=p_skill;
 if b.state='closed' then
  return query select true,'closed'::text,b.consecutive_failures,null::timestamptz,null::uuid; return;
 end if;
 if b.state='open' and b.opened_at+make_interval(secs=>b.reset_timeout_ms/1000.0)<=now_at then
  update public.orchestration_circuit_breakers set state='half-open',probe_token=gen_random_uuid(),
   probe_owner=p_worker_id,probe_expires_at=now_at+make_interval(secs=>p_probe_lease_seconds),updated_at=now_at
  where tenant_id=p_tenant_id and skill=p_skill returning * into b;
  return query select true,b.state,b.consecutive_failures,null::timestamptz,b.probe_token; return;
 end if;
 if b.state='half-open' and (b.probe_expires_at is null or b.probe_expires_at<=now_at) then
  update public.orchestration_circuit_breakers set probe_token=gen_random_uuid(),probe_owner=p_worker_id,
   probe_expires_at=now_at+make_interval(secs=>p_probe_lease_seconds),updated_at=now_at
  where tenant_id=p_tenant_id and skill=p_skill returning * into b;
  return query select true,b.state,b.consecutive_failures,null::timestamptz,b.probe_token; return;
 end if;
 return query select false,b.state,b.consecutive_failures,
  case when b.state='open' then b.opened_at+make_interval(secs=>b.reset_timeout_ms/1000.0) else b.probe_expires_at end,
  null::uuid;
end; $$;

create or replace function public.record_orchestration_circuit_success(
 p_tenant_id text,p_skill text,p_probe_token uuid default null
) returns boolean language plpgsql security definer set search_path=public as $$
begin
 update public.orchestration_circuit_breakers set state='closed',consecutive_failures=0,opened_at=null,
  probe_token=null,probe_owner=null,probe_expires_at=null,last_success_at=clock_timestamp(),updated_at=clock_timestamp()
 where tenant_id=p_tenant_id and skill=p_skill
  and (state='closed' or (state='half-open' and p_probe_token is not null and probe_token=p_probe_token));
 return found;
end; $$;

create or replace function public.record_orchestration_circuit_failure(
 p_tenant_id text,p_skill text,p_failure_threshold integer default 5,p_reset_timeout_ms integer default 30000,
 p_probe_token uuid default null
) returns table(state text,failures integer,retry_at timestamptz)
language plpgsql security definer set search_path=public as $$
declare b public.orchestration_circuit_breakers; now_at timestamptz:=clock_timestamp();
begin
 select * into b from public.orchestration_circuit_breakers
 where tenant_id=p_tenant_id and skill=p_skill for update;
 if not found then
  insert into public.orchestration_circuit_breakers(tenant_id,skill,failure_threshold,reset_timeout_ms)
  values(p_tenant_id,p_skill,p_failure_threshold,p_reset_timeout_ms) returning * into b;
 end if;
 if b.state='half-open' then
  if p_probe_token is null or b.probe_token<>p_probe_token then return query select b.state,b.consecutive_failures,b.probe_expires_at; return; end if;
  update public.orchestration_circuit_breakers set state='open',consecutive_failures=greatest(consecutive_failures,p_failure_threshold),
   opened_at=now_at,probe_token=null,probe_owner=null,probe_expires_at=null,last_failure_at=now_at,updated_at=now_at
  where tenant_id=p_tenant_id and skill=p_skill returning * into b;
 elsif b.state='closed' then
  update public.orchestration_circuit_breakers set consecutive_failures=consecutive_failures+1,
   state=case when consecutive_failures+1>=p_failure_threshold then 'open' else 'closed' end,
   opened_at=case when consecutive_failures+1>=p_failure_threshold then now_at else null end,
   last_failure_at=now_at,updated_at=now_at
  where tenant_id=p_tenant_id and skill=p_skill returning * into b;
 end if;
 return query select b.state,b.consecutive_failures,
  case when b.state='open' then b.opened_at+make_interval(secs=>b.reset_timeout_ms/1000.0) else null::timestamptz end;
end; $$;

revoke all on function public.acquire_orchestration_circuit_permit(text,text,text,integer,integer,integer) from public,anon,authenticated;
revoke all on function public.record_orchestration_circuit_success(text,text,uuid) from public,anon,authenticated;
revoke all on function public.record_orchestration_circuit_failure(text,text,integer,integer,uuid) from public,anon,authenticated;
grant execute on function public.acquire_orchestration_circuit_permit(text,text,text,integer,integer,integer) to service_role;
grant execute on function public.record_orchestration_circuit_success(text,text,uuid) to service_role;
grant execute on function public.record_orchestration_circuit_failure(text,text,integer,integer,uuid) to service_role;
