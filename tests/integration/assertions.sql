\set ON_ERROR_STOP on
select set_config('test.task_a', :'task_a', false);
select set_config('test.task_b', :'task_b', false);
do $$
declare a public.orchestration_tasks; b public.orchestration_tasks; settled public.orchestration_tasks;
begin
  select * into a from public.orchestration_tasks where id = current_setting('test.task_a');
  select * into b from public.orchestration_tasks where id = current_setting('test.task_b');
  if a.status <> 'running' or b.status <> 'running' or a.lease_token is null or b.lease_token is null then
    raise exception 'claimed rows missing active leases';
  end if;
  select * into settled from public.renew_orchestration_task_lease(a.id,a.lease_owner,a.lease_token,45);
  if settled.id is null then raise exception 'valid lease renewal failed'; end if;
  select * into settled from public.complete_orchestration_task(a.id,a.lease_owner,a.lease_token,'{"ok":true}');
  if settled.status <> 'completed' then raise exception 'valid lease completion failed'; end if;
  select * into settled from public.complete_orchestration_task(b.id,'wrong-worker',b.lease_token,'{}');
  if settled.id is not null then raise exception 'stale/wrong worker was allowed to complete'; end if;
  update public.orchestration_tasks set lease_expires_at=now()-interval '1 second' where id=b.id;
  select * into settled from public.claim_orchestration_task(b.lease_owner,30);
  if settled.id <> b.id or settled.attempts <> b.attempts+1 then raise exception 'expired lease was not safely reclaimed'; end if;
end $$;
