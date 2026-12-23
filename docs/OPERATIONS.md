# Operations and deployment

## Runtime prerequisites

- Node.js 20 or newer.
- A private runtime capable of running a long-lived Node.js HTTP process. GitHub Pages hosts the static control-center page only; it does not run this API server.
- Set `SUPER_INTELLIGENCE_API_KEY` in the runtime secret manager. Production requests to protected routes must send it as a bearer token.
- Keep `SUPABASE_SERVICE_ROLE_KEY` and `OPENAI_API_KEY` server-side. Never put them in browser code, a committed `.env` file, or a public build artifact.

## Storage modes

The service reports its active mode at `GET /health` and `GET /v1/metrics`.

- `ephemeral-memory`: suitable only for local development and disposable tests. Memory records, agents, tasks, and events are lost when the process exits.
- `supabase-pgvector`: semantic memory records persist after `migrations/001_pgvector.sql`.
- `supabase-normalized-lease-queue`: agent, task, and event records use normalized tables after `migrations/003_normalized_queue.sql`. Workers claim queued or expired tasks using `FOR UPDATE SKIP LOCKED`; a lease token/owner check prevents stale workers from completing tasks after lease expiry or reassignment. Idempotency keys make enqueue retries safe. This supports multiple workers sharing one database.

The legacy JSONB snapshot adapter remains for compatibility, but Supabase-backed task and agent APIs now use the normalized queue as their source of truth. Unit and adapter tests cover lease RPC request construction, snapshot compatibility, and API behavior; a live Supabase migration and real-database concurrency/restart test have not yet been run because no project credentials are configured here.

## Database and embeddings

The migration declares `vector(1536)`. Configure the embedding provider to emit exactly 1,536 dimensions. A model or provider that returns a different dimension is incompatible until the migration and index are updated together.

Apply migrations `001_pgvector.sql`, `002_orchestration_state.sql`, and `003_normalized_queue.sql` through a controlled database migration process. Restrict the service-role credential to the server runtime and rotate it if exposed. Back up the database and test restoration before relying on it for valuable content history.

## Health and telemetry

- `GET /health` is an unauthenticated liveness-style endpoint and reports configured adapters and skill names.
- `GET /v1/metrics` is authenticated and reports current agent/task counts, status totals, active execution, skills, and both memory and orchestration storage modes.
- `GET /v1/events` is authenticated and returns a bounded recent event history.

These endpoints are not a substitute for external uptime monitoring, log retention, alerting, or durable metrics. Avoid exposing the authenticated routes directly to browsers or untrusted networks.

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

- The durable worker queue requires a live Supabase project and service-role credentials; integration tests against an actual provisioned database remain a deployment gate.
- There is no built-in rate limiter or independent distributed scheduler; multiple API instances can coordinate task claims through the shared Supabase queue.
- There is no configured production hosting target or runtime secret set in this repository.
- External research/source retrieval and publishing integrations are not connected.
- No production readiness claim should be made until these items are addressed and tested for the intended deployment.
