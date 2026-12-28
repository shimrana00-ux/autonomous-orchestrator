# Eleanor Ridge Super Intelligence

[![Live](https://img.shields.io/badge/Live-shimrana00--ux.github.io-2ea44f)](https://shimrana00-ux.github.io/autonomous-orchestrator/) [![Eleanor Ridge](https://img.shields.io/badge/Eleanor_Ridge-200_tools-0b3d2e)](https://shimrana00-ux.github.io/fin/) [![Built by Shimran Alam](https://img.shields.io/badge/Built_by-Shimran_Alam-blue)](https://github.com/shimrana00-ux)

**Live:** https://shimrana00-ux.github.io/autonomous-orchestrator/

A modular, testable foundation for persistent multi-agent orchestration and semantic memory.

## Current capabilities

- Capability-aware agent assignment (workers only receive skills they explicitly support).
- Dependency-aware task scheduling with bounded concurrency.
- Retry limits, durable exponential backoff with jitter, terminal failure propagation, and tenant-scoped dead-letter retention.
- Deadlock protection: unresolved dependencies and unstaffed skills become blocked instead of spinning forever.
- Semantic vector similarity and configurable deduplication decisions.
- Brand-isolated memory search.
- Supabase PostgreSQL + pgvector semantic-memory persistence.
- Supabase normalized agent, task, and event tables with transactional worker leases, idempotent enqueue, and stale-lease recovery.
- Lease-aware autonomous worker runtime with polling, periodic lease renewal, durable liveness heartbeats, tenant-scoped distributed provider circuit breakers, correlated worker traces, structured task telemetry, capability registration, graceful shutdown, and failure settlement.
- Queue-driven worker autoscaling with bounded in-process concurrency, sustained-pressure scale-up, idle scale-down, cooldown hysteresis, and configurable safety limits.
- Tenant-scoped worker operations endpoints with online/busy/draining/stale classification, heartbeat age, queue throughput, stalled-task detection, and lease-recovery signals.
- Authenticated dead-letter inspection, failure filtering, pagination, and audited controlled replay into fresh queued tasks.
- Same-origin operations dashboard at `/ops`; tenant tokens remain in browser-tab memory and are never stored in local storage.
- Queue observability including oldest queued task timestamp and age, rolling SLOs, request latency histograms, and Prometheus export.
- OpenAI-compatible embedding and reasoning adapters.
- Authenticated HTTP API for health checks, memory writes/search, agent registration, task scheduling/execution, skill discovery, and event inspection.
- Request-body limits, secure response headers, scoped tenant API credentials, per-tenant rate limits, and tenant-filtered audit history.
- Automated Node.js unit tests plus PostgreSQL/pgvector migration, RPC, lease, recovery, distributed-breaker, trace-propagation, and concurrent-claim integration tests in GitHub Actions.
- W3C distributed request tracing, newline-delimited structured JSON logs, bounded rolling SLO measurements, endpoint performance summaries, Prometheus exposition, and optional rate-limited HTTPS alert webhooks.

## Quick start

Requires Node.js 20+.

```bash
npm install
npm run check
npm test
```

Run the live PostgreSQL integration suite locally with PostgreSQL 16 + pgvector and `DATABASE_URL` configured:

```bash
bash scripts/test-postgres-integration.sh
```

For local in-memory health checks:

```bash
npm start
curl http://localhost:8787/health
```

Configure the service before production use:

- `SUPER_INTELLIGENCE_API_KEY`: legacy single-tenant administrator credential; use `TENANT_API_KEYS` for scoped tenant credentials.
- `TENANT_API_KEYS`: JSON array of `{ token, tenantId, scopes }` records; tokens must be at least 24 characters. Supported scopes include `memory:read`, `memory:write`, `agents:read`, `agents:write`, `tasks:read`, `tasks:write`, `workers:claim`, `workers:settle`, `workers:read`, `metrics:read`, and `audit:read`.
- `API_RATE_LIMIT_PER_MINUTE`: per-tenant/IP API request budget; defaults to 120.
- `OPENAI_API_KEY`: enables query/write embeddings and model reasoning skills.
- `EMBEDDING_MODEL`: defaults to `text-embedding-3-small`.
- `CHAT_MODEL`: defaults to `gpt-4.1-mini`.
- `SUPABASE_URL` and `SUPABASE_SERVICE_ROLE_KEY`: enables persistent pgvector storage.
- `PORT`: defaults to 8787.
- `TENANT_ID`: worker tenant namespace; defaults to `eleanor-ridge`.
- `WORKER_ID`: optional worker identity prefix; each process adds a random suffix so replicas never share a heartbeat identity.
- `WORKER_CONCURRENCY`: worker slots per process (integer 1–32; default 1). Each slot registers a distinct worker ID and claims independently from the shared transactional queue. Scale across processes/instances by increasing the hosting service instance count; ensure each instance has adequate CPU/memory and use a shared database-backed queue.
- `WORKER_LEASE_SECONDS`: worker lease duration (15–900 seconds; default 60).
- `WORKER_POLL_INTERVAL_MS`: idle queue polling interval (default 1500).
- `WORKER_HEARTBEAT_INTERVAL_MS`: durable worker liveness heartbeat interval (default 15000).
- `WORKER_STALE_SECONDS`: API threshold for classifying a worker heartbeat as stale (default 60).
- `WORKER_CIRCUIT_FAILURE_THRESHOLD`: consecutive provider failures before opening the shared tenant/provider circuit (default 5).
- `WORKER_CIRCUIT_RESET_MS`: cooldown before one fleet-wide half-open probe is allowed (default 30000).
- `SLO_AVAILABILITY_TARGET`: rolling 15-minute HTTP availability target (default 0.999).
- `SLO_LATENCY_TARGET_MS`: rolling p95 latency target in milliseconds (default 1000).
- `ALERT_WEBHOOK_URL` and optional `ALERT_WEBHOOK_TOKEN`: HTTPS endpoint and bearer token for rate-limited aggregate SLO alerts.

Apply `migrations/001_pgvector.sql` through `migrations/009_distributed_trace_context.sql` in order to a Supabase project before enabling persistent memory and durable workers. Migration 008 coordinates provider circuit breakers across worker replicas; migration 009 persists trace IDs across the durable task lifecycle. The vector migration uses 1,536-dimensional embeddings; use a matching embedding model/output dimension. Migration 004 adds tenant-scoped composite keys and tenant-aware queue/memory RPCs. With Supabase configured, agent registrations, tasks, and events use normalized tables. Workers claim tasks through transactional RPCs with leases; idempotency keys prevent duplicate enqueue, and expired leases are rescheduled with backoff or dead-lettered at the attempt limit. Run a durable worker as a separate long-lived process with `npm run startWorker`. It registers its built-in capabilities, claims matching tasks, renews leases while handlers execute, and only settles tasks with its current lease token. Run multiple worker processes or hosting instances against the same Supabase queue. Each process generates a unique identity suffix, and each slot has its own identity. `WORKER_CONCURRENCY` bounds slots per process from 1 to 32; start conservatively and increase only after observing queue lag, task duration, provider rate limits, and memory/CPU. The database lease claim remains the coordination point, so instances do not need a shared in-memory coordinator. Without Supabase, the local development scheduler remains process-local.

## API

- `GET /health` — service status and active storage mode.
- `POST /v1/memories` — upsert a memory with an embedding or configured embedding provider.
- `POST /v1/memories/search` — semantic search by query and brand.
- `GET /v1/skills` — list built-in skills.
- `POST /v1/agents`, `GET /v1/agents` — register and inspect capability-scoped workers.
- `POST /v1/tasks`, `GET /v1/tasks` — enqueue and inspect tasks. In Supabase mode, workers use the durable lease API.
- `POST /v1/queue/claim` — transactionally claim one task with a worker lease.
- `POST /v1/queue/:taskId/complete` and `/fail` — settle a task only when the worker owns its unexpired lease.
- `POST /v1/tasks/run` — local development scheduler only; disabled in durable Supabase mode.
- `GET /v1/events` — inspect the execution event log.
- `GET /v1/metrics` — inspect tenant-scoped task/agent counts, HTTP request performance, rolling SLOs, storage modes, and queue age; requires `metrics:read`.
- `GET /v1/metrics/prometheus` — scrape Prometheus counters, request-latency histograms, and SLO gauges; requires `metrics:read`.
- `GET /v1/ops/workers` — inspect durable worker heartbeats, online/busy/draining/stale counts, heartbeat age, current task, and last task outcome; requires `workers:read`.
- `GET /v1/ops/queue` — inspect queue lag, completed/failed throughput, stalled tasks, and expired-lease recovery signals; requires `metrics:read`.
- `GET /ops` — browser-based operational dashboard; authenticate within the page using a tenant token with `metrics:read` and `workers:read`.
- `GET /v1/security/audit` — inspect recent tenant-scoped security audit events; requires `audit:read`.

## Durable worker process

Set `SUPABASE_URL` and `SUPABASE_SERVICE_ROLE_KEY`, plus `OPENAI_API_KEY` when using embedding or reasoning skills, then run `npm run startWorker`. The worker only executes skills registered in its local `SkillRegistry`; task payloads cannot provide executable code. It uses lease tokens for completion/failure and stops polling on SIGTERM/SIGINT after the active handler returns. A lost lease prevents the worker from settling the task. The handler itself is not forcibly cancelled, so skill handlers should use bounded network timeouts and be safe to retry.

Protected endpoints require `Authorization: Bearer <token>`. Tenant credentials are explicitly scoped and data queries/RPCs carry the authenticated tenant ID. Multiple tenants require Supabase; ephemeral mode is single-tenant only. Security audit events persist in Supabase when configured (otherwise a bounded in-process ring buffer). The API rate limiter is per process and must be backed by a shared gateway/distributed limiter for horizontally scaled API deployments. Without Supabase, memory and orchestration state are ephemeral. The authenticated metrics endpoint reports active storage modes, live task/agent counts, rolling 15-minute SLOs, and process-local HTTP performance; Prometheus export is available for external aggregation and durable retention. See the telemetry section in `docs/OPERATIONS.md`. Production should use Supabase and keep the service-role key server-side only.

## Operations

GitHub Actions provisions a disposable PostgreSQL 16 + pgvector service, applies all nine release migrations, and verifies concurrent `SKIP LOCKED` claims, enqueue events, idempotency constraints, lease renewal, fencing, and expired-lease recovery. See [docs/OPERATIONS.md](docs/OPERATIONS.md) for deployment prerequisites, storage-mode limits, monitoring guidance, and the release checklist.

The repository also includes a Render Blueprint (`render.yaml`) defining the API and durable worker as separate Ohio-region services. Render auto-deploy is disabled so the GitHub production release can apply database migrations before triggering both services for the exact approved commit. One-time Blueprint provisioning and deploy-hook secrets are documented in [docs/OPERATIONS.md](docs/OPERATIONS.md).

The manually triggered **Eleanor Ridge Production Release** workflow requires a protected GitHub `production` environment. It checks successful CI for the exact main commit, applies versioned Supabase migrations, builds and publishes a non-root API image to GHCR with provenance/SBOM, then triggers the Render API and worker deploy hooks for that exact commit, waits for persistent API health, and runs authenticated metrics and audit checks. The GHCR image is retained as an immutable release artifact; Render builds its services from the linked Git commit.

## Important boundaries

This repository provides an execution foundation, not a self-modifying unrestricted agent. Skills are explicitly registered code; the coordinator does not execute arbitrary model-generated code. Provider credentials, database provisioning, deployment, and external model connections must be configured separately.

## License

MIT.


## External observability stack

The API supports per-replica OTLP/HTTP metrics export. Each API process reports a unique instance ID, request/error counters, route-level latency histograms, and rolling SLO samples to the OpenTelemetry Collector. Prometheus aggregates those series across replicas and persists 30 days of metrics; Grafana ships with a provisioned Eleanor Ridge dashboard and alert-state timeline.

Start the monitoring stack with Docker Compose:

```bash
export GF_SECURITY_ADMIN_PASSWORD='use-a-long-unique-secret'
docker compose -f docker-compose.observability.yml up -d
```

Configure the API with `OTEL_EXPORTER_OTLP_ENDPOINT=http://127.0.0.1:4318` when it runs on the same host. Containers on the Compose network use `http://otel-collector:4318`. Remote services must use private networking or a TLS-protected collector endpoint; never expose the unauthenticated receiver publicly. Monitoring interfaces bind to localhost by default.

See [Operations and deployment](docs/OPERATIONS.md#external-telemetry-opentelemetry-prometheus-grafana-and-alert-history) for service ports, secret configuration, alert routing, retention, backups, and production limitations. Validate the stack with `bash scripts/test-observability-stack.sh`.


## Worker-fleet observability

Durable worker processes can export OTLP/HTTP metrics to the same collector as the API. Worker series identify themselves as `eleanor-ridge-worker` and include task lifecycle totals, in-flight work, queue-wait and execution histograms, heartbeat health, lease-renewal failures, and provider circuit denials. Configure `OTEL_EXPORTER_OTLP_ENDPOINT` (or the metrics-specific endpoint) and optional collector headers in the worker runtime secret manager; leave them unset to disable export. See [Worker-fleet telemetry](docs/OPERATIONS.md#worker-fleet-telemetry) for metric scope and cardinality limits.


The provisioned Grafana overview includes worker-fleet drilldowns by replica and skill: in-flight slots, task throughput/outcomes, queue-wait and execution p95, heartbeat health, lease failures, provider circuit denials, and skill-level throughput. See [Worker-fleet Grafana dashboard](docs/OPERATIONS.md#worker-fleet-grafana-dashboard).


## Distributed tracing

The API, asynchronous worker tasks, and OpenAI-compatible provider calls emit W3C-correlated OTLP spans. Task enqueue persists the API parent span so a worker execution remains in the same distributed trace after queue handoff. Configure `OTEL_EXPORTER_OTLP_ENDPOINT` (or `OTEL_EXPORTER_OTLP_TRACES_ENDPOINT`) to enable trace export; without it, tracing export is disabled and request/task processing continues normally. The observability Compose stack includes Grafana Tempo with persistent seven-day trace storage and a provisioned Grafana trace explorer. See [Distributed tracing with OpenTelemetry and Tempo](docs/OPERATIONS.md#distributed-tracing-with-opentelemetry-and-tempo).
