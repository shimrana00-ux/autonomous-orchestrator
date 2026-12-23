\set ON_ERROR_STOP on
insert into public.orchestration_agents(id,tenant_id,role,skills,status)
values ('integration-worker-a','eleanor-ridge','test','{integration.echo}','active'),
       ('integration-worker-b','eleanor-ridge','test','{integration.echo}','active')
on conflict (tenant_id,id) do update set skills=excluded.skills,status='active';

insert into public.orchestration_tasks(id,tenant_id,skill,input,priority,max_attempts,idempotency_key)
values ('integration-task-a','eleanor-ridge','integration.echo','{"value":"a"}',10,3,'integration-key-a'),
       ('integration-task-b','eleanor-ridge','integration.echo','{"value":"b"}',9,3,'integration-key-b')
on conflict (tenant_id,id) do nothing;

insert into public.orchestration_tasks(id,tenant_id,skill,idempotency_key)
values ('integration-task-duplicate','eleanor-ridge','integration.echo','integration-key-a')
on conflict (tenant_id,idempotency_key) do nothing;

do $$
begin
  if not exists (select 1 from public.orchestration_events where tenant_id='eleanor-ridge' and task_id='integration-task-a' and event_type='task.queued') then
    raise exception 'enqueue trigger did not persist tenant-scoped task.queued event';
  end if;
  if (select count(*) from public.orchestration_tasks where tenant_id='eleanor-ridge' and idempotency_key='integration-key-a') <> 1 then
    raise exception 'tenant-scoped idempotency key uniqueness failed';
  end if;
  if exists (select 1 from public.orchestration_tasks where tenant_id='eleanor-ridge' and id='integration-task-duplicate') then
    raise exception 'idempotent duplicate enqueue was not ignored';
  end if;
end $$;


-- Durable worker liveness records are isolated by tenant and upserted by worker identity.
insert into public.orchestration_worker_heartbeats(tenant_id,worker_id,status,skills,last_seen_at,metadata)
values('eleanor-ridge','integration-worker-a','online','{integration.echo}',now(),'{"source":"integration"}')
on conflict(tenant_id,worker_id) do update set status=excluded.status,last_seen_at=excluded.last_seen_at;
update public.orchestration_worker_heartbeats set status='busy',current_task_id='integration-task-a',last_task_id='integration-task-b',last_task_outcome='completed'
where tenant_id='eleanor-ridge' and worker_id='integration-worker-a';
do $worker_heartbeat_test$
begin
 if not exists(select 1 from public.orchestration_worker_heartbeats where tenant_id='eleanor-ridge' and worker_id='integration-worker-a' and status='busy' and current_task_id='integration-task-a' and last_task_outcome='completed') then
  raise exception 'worker heartbeat upsert did not persist runtime state';
 end if;
 if exists(select 1 from public.orchestration_worker_heartbeats where tenant_id='tenant-b' and worker_id='integration-worker-a') then
  raise exception 'worker heartbeat leaked across tenants';
 end if;
end $worker_heartbeat_test$;

-- Different tenants may reuse identifiers and idempotency keys safely.
insert into public.orchestration_agents(id,tenant_id,role,skills,status)
values('integration-worker-a','tenant-b','test','{integration.echo}','active');
insert into public.orchestration_tasks(id,tenant_id,skill,input,priority,max_attempts,idempotency_key)
values('integration-task-a','tenant-b','integration.echo','{"value":"tenant-b"}',20,3,'integration-key-a');
do $tenant_test$
declare claimed public.orchestration_tasks;
begin
 select * into claimed from public.claim_orchestration_task_for_tenant('tenant-b','integration-worker-a',30);
 if claimed.id <> 'integration-task-a' or claimed.tenant_id <> 'tenant-b' then
   raise exception 'tenant B did not claim its own task';
 end if;
 if (select status from public.orchestration_tasks where tenant_id='eleanor-ridge' and id='integration-task-a') <> 'queued' then
   raise exception 'tenant B claim crossed into tenant A data';
 end if;
end $tenant_test$;

-- Semantic-memory IDs can also be reused across tenants, and search RPC
-- results are constrained by the authenticated tenant argument.
with shared as (select gen_random_uuid() as id)
insert into public.content_memory(id,tenant_id,brand,title,summary,status,published_at,embedding)
select shared.id,tenant.tenant_id,'Shared Brand','Tenant record','Scoped memory','published',now(),array_fill(0::real,ARRAY[1536])::vector
from shared cross join (values('tenant-a'),('tenant-b')) as tenant(tenant_id);

do $memory_tenant_test$
declare count_a integer; count_b integer;
begin
 select count(*) into count_a from public.search_content_memory_for_tenant(array_fill(0::real,ARRAY[1536])::vector,'tenant-a','Shared Brand');
 select count(*) into count_b from public.search_content_memory_for_tenant(array_fill(0::real,ARRAY[1536])::vector,'tenant-b','Shared Brand');
 if count_a<>1 or count_b<>1 then raise exception 'tenant-filtered semantic memory search leaked or lost records'; end if;
end $memory_tenant_test$;

insert into public.security_audit_events(tenant_id,action,method,path)
values('tenant-a','request.accepted','GET','/v1/tasks'),('tenant-b','scope.denied','POST','/v1/tasks');
do $audit_tenant_test$
begin
 if (select count(*) from public.security_audit_events where tenant_id='tenant-a')<>1 then
  raise exception 'tenant audit event isolation failed';
 end if;
end $audit_tenant_test$;

-- Durable retry scheduling and terminal dead-letter retention.
insert into public.orchestration_tasks(id,tenant_id,skill,input,priority,max_attempts,idempotency_key)
values('integration-retry-task','eleanor-ridge','integration.echo','{"case":"retry"}',999,2,'integration-retry-key')
on conflict(tenant_id,id) do nothing;
do $self_healing_test$
declare claimed public.orchestration_tasks; failed public.orchestration_tasks;
begin
 select * into claimed from public.claim_orchestration_task_for_tenant('eleanor-ridge','integration-worker-a',30);
 if claimed.id <> 'integration-retry-task' then raise exception 'priority retry test task was not claimed first'; end if;
 select * into failed from public.fail_orchestration_task_for_tenant('eleanor-ridge',claimed.id,'integration-worker-a',claimed.lease_token,'transient provider failure','execution');
 if failed.status <> 'queued' or failed.retry_at is null or failed.retry_at <= now() then raise exception 'transient failure did not receive a future retry_at'; end if;
 if exists(select 1 from public.orchestration_dead_letters where tenant_id='eleanor-ridge' and task_id=claimed.id) then raise exception 'retryable failure was incorrectly dead-lettered'; end if;
 update public.orchestration_tasks set retry_at=now()-interval '1 second' where tenant_id='eleanor-ridge' and id=claimed.id;
 select * into claimed from public.claim_orchestration_task_for_tenant('eleanor-ridge','integration-worker-a',30);
 if claimed.id <> 'integration-retry-task' or claimed.attempts <> 2 then raise exception 'eligible retry was not reclaimed on second attempt'; end if;
 select * into failed from public.fail_orchestration_task_for_tenant('eleanor-ridge',claimed.id,'integration-worker-a',claimed.lease_token,'terminal provider failure','execution');
 if failed.status <> 'failed' or failed.dead_lettered_at is null then raise exception 'exhausted task was not marked terminal'; end if;
 if not exists(select 1 from public.orchestration_dead_letters where tenant_id='eleanor-ridge' and task_id=claimed.id and attempts=2 and failure_class='execution') then raise exception 'terminal task was not retained in tenant dead-letter table'; end if;
 if not exists(select 1 from public.orchestration_events where tenant_id='eleanor-ridge' and task_id=claimed.id and event_type='task.dead_lettered') then raise exception 'dead-letter event was not recorded'; end if;
end $self_healing_test$;

-- Explicitly permanent failures bypass retries and are dead-lettered immediately.
insert into public.orchestration_tasks(id,tenant_id,skill,input,priority,max_attempts,idempotency_key)
values('integration-permanent-task','eleanor-ridge','integration.echo','{"case":"permanent"}',1000,5,'integration-permanent-key')
on conflict(tenant_id,id) do nothing;
do $permanent_failure_test$
declare claimed public.orchestration_tasks; failed public.orchestration_tasks;
begin
 select * into claimed from public.claim_orchestration_task_for_tenant('eleanor-ridge','integration-worker-a',30);
 if claimed.id <> 'integration-permanent-task' then raise exception 'permanent failure test task was not claimed'; end if;
 select * into failed from public.fail_orchestration_task_for_tenant('eleanor-ridge',claimed.id,'integration-worker-a',claimed.lease_token,'invalid task input','permanent');
 if failed.status <> 'failed' or failed.retry_at is not null or failed.dead_lettered_at is null then raise exception 'permanent failure was incorrectly retried'; end if;
 if not exists(select 1 from public.orchestration_dead_letters where tenant_id='eleanor-ridge' and task_id=claimed.id and failure_class='permanent') then raise exception 'permanent failure was not dead-lettered'; end if;
end $permanent_failure_test$;
