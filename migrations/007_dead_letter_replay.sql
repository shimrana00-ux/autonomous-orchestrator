-- Controlled, tenant-scoped replay of retained dead-letter tasks.
create or replace function public.replay_orchestration_dead_letter_for_tenant(
 p_tenant_id text,p_dead_letter_id bigint,p_requested_by text default 'operator'
) returns setof public.orchestration_tasks
language plpgsql security definer set search_path=public as $$
declare dead public.orchestration_dead_letters; replayed public.orchestration_tasks; replay_id text;
begin
 if p_tenant_id is null or length(trim(p_tenant_id))<2 or length(p_tenant_id)>80 then raise exception 'invalid tenant'; end if;
 if p_dead_letter_id is null or p_dead_letter_id<1 then raise exception 'invalid dead-letter ID'; end if;
 if p_requested_by is null or length(trim(p_requested_by))<1 or length(p_requested_by)>120 then raise exception 'invalid operator'; end if;
 select * into dead from public.orchestration_dead_letters
 where tenant_id=p_tenant_id and id=p_dead_letter_id for update;
 if not found then raise exception 'dead letter not found for tenant'; end if;
 replay_id='replay-'||gen_random_uuid()::text;
 insert into public.orchestration_tasks(id,tenant_id,skill,input,depends_on,priority,status,attempts,max_attempts,idempotency_key)
 values(replay_id,p_tenant_id,dead.skill,dead.input,'{}',0,'queued',0,dead.max_attempts,'dead-letter-replay:'||dead.id||':'||gen_random_uuid()::text)
 returning * into replayed;
 insert into public.orchestration_events(task_id,tenant_id,event_type,payload)
 values(replay_id,p_tenant_id,'task.dead_letter_replayed',jsonb_build_object(
  'dead_letter_id',dead.id,'original_task_id',dead.task_id,'requested_by',p_requested_by,
  'failure_class',dead.failure_class,'original_attempts',dead.attempts));
 return next replayed;
end; $$;
revoke all on function public.replay_orchestration_dead_letter_for_tenant(text,bigint,text) from public,anon,authenticated;
grant execute on function public.replay_orchestration_dead_letter_for_tenant(text,bigint,text) to service_role;
