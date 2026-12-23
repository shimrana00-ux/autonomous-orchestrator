-- Preserve W3C trace correlation from API enqueue through distributed worker execution.
alter table public.orchestration_tasks add column if not exists trace_id text;
do $trace_constraint$
begin
 if not exists(select 1 from pg_constraint where conname='orchestration_tasks_trace_id_format') then
  alter table public.orchestration_tasks add constraint orchestration_tasks_trace_id_format
   check (trace_id is null or trace_id ~ '^[0-9a-f]{32}$');
 end if;
end $trace_constraint$;
create index if not exists orchestration_tasks_trace_id_idx
 on public.orchestration_tasks(tenant_id,trace_id) where trace_id is not null;
