#!/usr/bin/env bash
set -euo pipefail
: "${DATABASE_URL:?DATABASE_URL is required}"
ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
PSQL=(psql "$DATABASE_URL" -X -v ON_ERROR_STOP=1 -qAt)
MIGRATION_DIR="$(mktemp -d)"
trap 'rm -rf "$MIGRATION_DIR"' EXIT
bash "$ROOT/scripts/prepare-supabase-migrations.sh" "$MIGRATION_DIR"
"${PSQL[@]}" -f "$ROOT/tests/integration/bootstrap.sql"
for migration in "$MIGRATION_DIR"/*.sql; do
  "${PSQL[@]}" -f "$migration"
done
"${PSQL[@]}" -f "$ROOT/tests/integration/assertions.sql"
# Hold each claimed row lock briefly. A second concurrent claimant must skip the
# first worker's locked row and receive the other task, never the same task.
"${PSQL[@]}" -F '|' -c "begin; select id from public.claim_orchestration_task_for_tenant('eleanor-ridge','integration-worker-a',30); select pg_sleep(2); commit;" > /tmp/er-worker-a.out &
pid_a=$!
"${PSQL[@]}" -F '|' -c "begin; select id from public.claim_orchestration_task_for_tenant('eleanor-ridge','integration-worker-b',30); select pg_sleep(2); commit;" > /tmp/er-worker-b.out &
pid_b=$!
wait "$pid_a"
wait "$pid_b"
task_a="$(grep -E '^integration-task-' /tmp/er-worker-a.out | head -n1)"
task_b="$(grep -E '^integration-task-' /tmp/er-worker-b.out | head -n1)"
if [[ -z "$task_a" || -z "$task_b" || "$task_a" == "$task_b" ]]; then
  echo "Concurrent claim failed: worker A='$task_a', worker B='$task_b'" >&2
  cat /tmp/er-worker-a.out /tmp/er-worker-b.out >&2
  exit 1
fi
"${PSQL[@]}" -v task_a="$task_a" -v task_b="$task_b" <<'SQL'
select set_config('test.task_a', :'task_a', false);
select set_config('test.task_b', :'task_b', false);
do $worker_test$
declare a public.orchestration_tasks; b public.orchestration_tasks; settled public.orchestration_tasks;
begin
  select * into a from public.orchestration_tasks where tenant_id='eleanor-ridge' and id = current_setting('test.task_a');
  select * into b from public.orchestration_tasks where tenant_id='eleanor-ridge' and id = current_setting('test.task_b');
  if a.status <> 'running' or b.status <> 'running' or a.lease_token is null or b.lease_token is null then
    raise exception 'claimed rows missing active leases';
  end if;
  select * into settled from public.renew_orchestration_task_lease_for_tenant('eleanor-ridge',a.id,a.lease_owner,a.lease_token,45);
  if settled.id is null then raise exception 'valid lease renewal failed'; end if;
  select * into settled from public.complete_orchestration_task_for_tenant('eleanor-ridge',a.id,a.lease_owner,a.lease_token,'{"ok":true}');
  if settled.status <> 'completed' then raise exception 'valid lease completion failed'; end if;
  select * into settled from public.complete_orchestration_task_for_tenant('eleanor-ridge',b.id,'wrong-worker',b.lease_token,'{}');
  if settled.id is not null then raise exception 'stale/wrong worker was allowed to complete'; end if;
  update public.orchestration_tasks set lease_expires_at=now()-interval '1 second' where tenant_id='eleanor-ridge' and id=b.id;
  select * into settled from public.claim_orchestration_task_for_tenant('eleanor-ridge',b.lease_owner,30);
  if settled.id <> b.id or settled.attempts <> b.attempts+1 then raise exception 'expired lease was not safely reclaimed'; end if;
end $worker_test$;
SQL
echo "PostgreSQL integration passed: migrations, enqueue event, idempotency, tenant isolation, worker heartbeat persistence, concurrent SKIP LOCKED claims, lease renewal, completion fencing, and expired-lease recovery."

# Exercise durable retry timing and terminal dead-letter retention after the
# concurrent-claim test has finished, so these high-priority fixtures cannot
# interfere with its two-worker assertions.
"${PSQL[@]}" <<'SQL'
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
SQL
echo "Self-healing integration passed: exponential retry eligibility, attempt exhaustion, tenant-scoped dead-letter retention, and immediate permanent-failure dead-lettering."

