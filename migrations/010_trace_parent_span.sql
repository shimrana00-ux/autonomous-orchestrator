-- Preserve the API request span as the parent of the asynchronous worker task span.
alter table public.orchestration_tasks add column if not exists trace_parent_span_id text;
do $trace_parent_constraint$
begin
 if not exists(select 1 from pg_constraint where conname='orchestration_tasks_trace_parent_span_id_format') then
  alter table public.orchestration_tasks add constraint orchestration_tasks_trace_parent_span_id_format
   check (trace_parent_span_id is null or trace_parent_span_id ~ '^[0-9a-f]{16}$');
 end if;
end $trace_parent_constraint$;
