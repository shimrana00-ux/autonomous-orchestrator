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
- `supabase-jsonb-snapshot`: agent registrations, tasks, and the bounded event log persist in `orchestration_state` after `migrations/002_orchestration_state.sql`. Interrupted running tasks are re-queued on restore when retry attempts remain. This is single-instance snapshot persistence, not a distributed scheduler or multi-writer queue.

The current implementation restores a persisted snapshot at startup and saves task state transitions during execution. Unit and adapter tests cover snapshot recovery and the Supabase REST contract; a live Supabase migration and real-database restart test have not yet been run because no project credentials are configured here.

## Database and embeddings

The migration declares `vector(1536)`. Configure the embedding provider to emit exactly 1,536 dimensions. A model or provider that returns a different dimension is incompatible until the migration and index are updated together.

Apply migrations `001_pgvector.sql` and `002_orchestration_state.sql` through a controlled database migration process. Restrict the service-role credential to the server runtime and rotate it if exposed. Back up the database and test restoration before relying on it for valuable content history.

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

- Orchestration state is persisted as a single JSONB snapshot; it is not yet a transactional multi-instance queue, and concurrent multi-process workers are not supported.
- There is no built-in rate limiter, distributed scheduler, or multi-instance coordination.
- There is no configured production hosting target or runtime secret set in this repository.
- External research/source retrieval and publishing integrations are not connected.
- No production readiness claim should be made until these items are addressed and tested for the intended deployment.
