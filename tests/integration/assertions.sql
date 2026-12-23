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
