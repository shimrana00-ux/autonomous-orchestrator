# Operations and deployment

## Runtime prerequisites

- Node.js 20 or newer.
- A private runtime capable of running a long-lived Node.js HTTP process. GitHub Pages hosts the static control-center page only; it does not run this API server.
- Store either `SUPER_INTELLIGENCE_API_KEY` (legacy single-tenant administrator) or `TENANT_API_KEYS` in the runtime secret manager. Tenant key JSON records contain a 24+ character token, a validated tenant ID, and explicit least-privilege scopes. Never commit tokens.
- Keep `SUPABASE_SERVICE_ROLE_KEY` and `OPENAI_API_KEY` server-side. Never put them in browser code, a committed `.env` file, or a public build artifact.

## Storage modes

The service reports its active mode at `GET /health` and `GET /v1/metrics`.

- `ephemeral-memory`: suitable only for local development and disposable tests. Memory records, agents, tasks, and events are lost when the process exits.
- `supabase-pgvector`: semantic memory records persist after `migrations/001_pgvector.sql`.
- `supabase-normalized-lease-queue`: agent, task, and event records use normalized tables after `migrations/004_tenant_security.sql`. Workers claim queued or expired tasks using `FOR UPDATE SKIP LOCKED`; a lease token/owner check prevents stale workers from completing tasks after lease expiry or reassignment. Idempotency keys make enqueue retries safe. This supports multiple workers sharing one database.

The legacy JSONB snapshot adapter remains for compatibility, but Supabase-backed task and agent APIs now use the normalized queue as their source of truth. The GitHub Actions integration job provisions disposable PostgreSQL 16 with pgvector, applies all four migrations, and exercises real database RPC behavior including concurrent `SKIP LOCKED` claims, lease renewal, fencing, and expired-lease recovery. This validates the migration and queue logic against PostgreSQL, but it is not a test against the user's actual Supabase project or production credentials.

## Autonomous worker runtime

Run `npm run startWorker` as a separate long-lived process after applying `migrations/003_normalized_queue.sql`. Configure `SUPABASE_URL` and `SUPABASE_SERVICE_ROLE_KEY`; configure `OPENAI_API_KEY` only when the selected built-in skills require model access. Set a unique `WORKER_ID` per process. `WORKER_LEASE_SECONDS` accepts 15–900 seconds and defaults to 60; `WORKER_POLL_INTERVAL_MS` defaults to 1500. Workers register their available skill names, poll for matching tasks, renew leases periodically, and settle only with the lease token returned by the claim. Run multiple processes with unique IDs to increase throughput.

SIGTERM/SIGINT stops new claims and lets the current handler finish. Handlers are not forcibly cancelled on shutdown or lease loss; use bounded I/O timeouts and idempotent side effects because a lease-expired task can be reclaimed and retried. Never treat task input as executable code.

## Database and embeddings

The migration declares `vector(1536)`. Configure the embedding provider to emit exactly 1,536 dimensions. A model or provider that returns a different dimension is incompatible until the migration and index are updated together.

Apply migrations `001_pgvector.sql`, `002_orchestration_state.sql`, `003_normalized_queue.sql`, and `004_tenant_security.sql` through a controlled database migration process. Restrict the service-role credential to the server runtime and rotate it if exposed. Back up the database and test restoration before relying on it for valuable content history.

## Health and telemetry

- `GET /health` is an unauthenticated liveness-style endpoint and reports configured adapters and skill names.
- `GET /v1/metrics` requires `metrics:read` and reports tenant-scoped agent/task counts, status totals, active execution, skills, and storage modes.
- `GET /v1/events` requires `audit:read` and returns tenant-filtered queue history.\n- `GET /v1/security/audit` requires `audit:read` and returns tenant-filtered security access/authorization events.

The API uses scoped tenant credentials, constant-time token digest comparison, per-tenant/IP request budgets, secure response headers, and a tenant-filtered audit log. Supabase mode persists audit events in `security_audit_events`; ephemeral mode retains a bounded in-process audit buffer. The built-in rate limiter is process-local, so horizontally scaled deployments must also enforce shared limits at an API gateway or distributed limiter. These endpoints are not a substitute for external uptime monitoring, log retention, alerting, or durable metrics. Avoid exposing the authenticated routes directly to browsers or untrusted networks.

## Release checklist

1. Review the exact commit and dependency changes.
2. Require GitHub Actions CI to pass `npm run check` and `npm test`.
3. Provision the runtime and secrets outside the repository.
4. Apply and verify the database migration before enabling Supabase storage.
5. Confirm `/health` reports the intended storage and provider configuration.
6. Confirm an authenticated `/v1/metrics` request works from a trusted operator environment.
7. Exercise a draft-memory write/search and a small task run in a non-production environment.
8. Verify logs, backups, restore procedures, and rollback steps.

## Current production blockers

- A real Supabase project, service-role credentials, and deployment target are not configured in this repository. Tenant isolation and durable audit behavior are implemented in migration 004 and exercised against disposable PostgreSQL in CI, but must still be applied and verified in the intended Supabase project. The disposable PostgreSQL CI integration suite validates schema and concurrent queue semantics, but real Supabase authentication/RLS configuration, network behavior, sustained load, and production shutdown still require environment-specific verification.
- The built-in API rate limiter is process-local, not distributed. Multi-instance deployments need a shared gateway/distributed limiter; multiple API instances can coordinate task claims through the shared Supabase queue.
- There is no configured production hosting target or runtime secret set in this repository.
- External research/source retrieval and publishing integrations are not connected.
- No production readiness claim should be made until these items are addressed and tested for the intended deployment.
