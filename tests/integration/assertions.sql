\set ON_ERROR_STOP on
insert into public.orchestration_agents(id,role,skills,status)
values ('integration-worker-a','test','{integration.echo}','active'),
       ('integration-worker-b','test','{integration.echo}','active')
on conflict (id) do update set skills=excluded.skills,status='active';

insert into public.orchestration_tasks(id,skill,input,priority,max_attempts,idempotency_key)
values ('integration-task-a','integration.echo','{"value":"a"}',10,3,'integration-key-a'),
       ('integration-task-b','integration.echo','{"value":"b"}',9,3,'integration-key-b')
on conflict (id) do nothing;

insert into public.orchestration_tasks(id,skill,idempotency_key)
values ('integration-task-duplicate','integration.echo','integration-key-a')
on conflict (idempotency_key) do nothing;

do $$
begin
  if not exists (select 1 from public.orchestration_events where task_id='integration-task-a' and event_type='task.queued') then
    raise exception 'enqueue trigger did not persist task.queued event';
  end if;
  if (select count(*) from public.orchestration_tasks where idempotency_key='integration-key-a') <> 1 then
    raise exception 'idempotency key uniqueness failed';
  end if;
  if exists (select 1 from public.orchestration_tasks where id='integration-task-duplicate') then
    raise exception 'idempotent duplicate enqueue was not ignored';
  end if;
end $$;
