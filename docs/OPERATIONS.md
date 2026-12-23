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

The legacy JSONB snapshot adapter remains for compatibility, but Supabase-backed task and agent APIs now use the normalized queue as their source of truth. The GitHub Actions integration job provisions disposable PostgreSQL 16 with pgvector, applies all ten migrations, and exercises real database RPC behavior including concurrent `SKIP LOCKED` claims, lease renewal, fencing, and expired-lease recovery. This validates the migration and queue logic against PostgreSQL, but it is not a test against the user's actual Supabase project or production credentials.

## Autonomous worker runtime

Run `npm run startWorker` as a separate long-lived process after applying `migrations/004_tenant_security.sql`. Configure `SUPABASE_URL` and `SUPABASE_SERVICE_ROLE_KEY`; configure `OPENAI_API_KEY` only when the selected built-in skills require model access. Set an optional `WORKER_ID` prefix per deployment. Each process appends a random suffix and each in-process slot gets its own distinct ID, preventing heartbeat collisions when a hosting provider starts multiple replicas with the same environment. `WORKER_CONCURRENCY` controls independent worker slots per process (integer 1–32; default 1). `WORKER_LEASE_SECONDS` accepts 15–900 seconds and defaults to 60; `WORKER_POLL_INTERVAL_MS` defaults to 1500. Workers register their available skill names, poll for matching tasks, renew leases periodically, and settle only with the lease token returned by the claim. By default, queue-driven autoscaling is enabled within each worker process: it samples queue depth and oldest queued age every 30 seconds, adds one slot after two sustained overload observations, and removes one slot after three idle observations. A 60-second cooldown prevents rapid oscillation. The default ceiling is 8 slots per process; set `WORKER_AUTOSCALER_ENABLED=false` to disable, `WORKER_AUTOSCALER_MIN_CONCURRENCY` (default 1) and `WORKER_AUTOSCALER_MAX_CONCURRENCY` (default 8) to bound capacity, `WORKER_AUTOSCALER_QUEUE_PER_WORKER` (default 2), `WORKER_AUTOSCALER_MAX_QUEUE_AGE_SECONDS` (default 30), `WORKER_AUTOSCALER_IDLE_OBSERVATIONS` (default 3), and `WORKER_AUTOSCALER_COOLDOWN_MS` (default 60000) to tune the policy. `WORKER_CONCURRENCY` sets the initial slot count and cannot be below the configured minimum or above the maximum. The autoscaler only changes in-process worker slots; it does not provision paid hosting instances or change provider instance counts.

### Scaling workers safely

Scale in two dimensions: (1) increase `WORKER_CONCURRENCY` for bounded parallel slots inside one process, or (2) increase the worker service instance count in the hosting provider for horizontal replicas. Every slot registers a unique heartbeat identity and independently claims from the shared Supabase transactional queue; `FOR UPDATE SKIP LOCKED` plus lease fencing prevents two workers from owning the same live claim. Begin with concurrency 1 and add capacity gradually. Watch `/v1/ops/workers` and `/v1/ops/queue` for active/busy workers, oldest queued-task age, throughput, failed tasks, and stale heartbeats. Set instance/slot limits against database connection capacity, CPU/memory, downstream provider rate limits, and task idempotency. Do not scale API replicas based on this worker setting: API rate limiting remains process-local and requires a shared gateway/distributed limiter before horizontally scaling the API. The Render Blueprint intentionally defines one worker service; adjust its instance count in Render after provisioning. This repository change does not provision or autoscale Render instances automatically.

SIGTERM/SIGINT stops new claims and lets the current handler finish. Handlers are not forcibly cancelled on shutdown or lease loss; use bounded I/O timeouts and idempotent side effects because a lease-expired task can be reclaimed and retried. Never treat task input as executable code.

## Database and embeddings

The migration declares `vector(1536)`. Configure the embedding provider to emit exactly 1,536 dimensions. A model or provider that returns a different dimension is incompatible until the migration and index are updated together.

Apply migrations `001_pgvector.sql` through `010_trace_parent_span.sql` in order through a controlled database migration process. Restrict the service-role credential to the server runtime and rotate it if exposed. Back up the database and test restoration before relying on it for valuable content history.

## Health and telemetry

- `GET /health` is an unauthenticated liveness-style endpoint and reports configured adapters and skill names.
- `GET /v1/metrics` requires `metrics:read` and reports tenant-scoped agent/task counts, status totals, queue age, active execution, skills, and storage modes.
- `GET /v1/ops/workers` requires `workers:read` and reports heartbeat-based worker health and stale-worker counts.
- `GET /v1/events` requires `audit:read` and returns tenant-filtered queue history.
- `GET /v1/security/audit` requires `audit:read` and returns tenant-filtered security access/authorization events.

The API uses scoped tenant credentials, constant-time token digest comparison, per-tenant/IP request budgets, secure response headers, and a tenant-filtered audit log. Supabase mode persists audit events in `security_audit_events`; ephemeral mode retains a bounded in-process audit buffer. The built-in rate limiter is process-local, so horizontally scaled deployments must also enforce shared limits at an API gateway or distributed limiter. These endpoints are not a substitute for external uptime monitoring, log retention, alerting, or durable metrics. Avoid exposing the authenticated routes directly to browsers or untrusted networks.


## Distributed tracing, SLOs, metrics, and alerts

Every HTTP request receives an `x-request-id`, an `x-trace-id`, and a W3C `traceparent` response header. Valid inbound W3C `traceparent` values are continued; malformed values are replaced with fresh trace context. Request logs are newline-delimited JSON with timestamp, severity, service, normalized route, method, status, duration, request ID, and trace ID. Query strings, request bodies, bearer tokens, and authorization headers are deliberately excluded. Worker logs carry the durable task trace ID; API-enqueued task trace IDs are persisted by migration `009_distributed_trace_context.sql` and survive enqueue, claim, and settlement. Model adapter calls forward a child W3C trace context.

`GET /v1/metrics` (scope `metrics:read`) now includes process-level HTTP totals, per-normalized-route request counts/errors/average latency, and a rolling 15-minute SLO snapshot. Defaults are a 99.9% availability target and a 1,000 ms p95 latency target; override with `SLO_AVAILABILITY_TARGET` (strictly between 0 and 1) and `SLO_LATENCY_TARGET_MS` (positive milliseconds). SLO calculations use a bounded in-memory sample window; metrics reset on process restart and are local to each API replica. They are not a durable historical metrics store.

`GET /v1/metrics/prometheus` exports Prometheus text-format counters, latency histograms, and SLO gauges under the same `metrics:read` scope. Scrape each API replica or forward the output into the organization's Prometheus/OpenTelemetry collector for long-term retention, cross-replica aggregation, dashboards, and alert history. Route labels are normalized to avoid task IDs and unbounded cardinality.

Optional generic HTTPS webhook alerts are configured with runtime-only `ALERT_WEBHOOK_URL` and optional `ALERT_WEBHOOK_TOKEN`. Availability and latency alerts are evaluated after requests, require at least 20 samples in the rolling window, and are rate-limited to one notification per alert type per five minutes per process. The webhook receives only the service name, alert type, timestamp, and aggregate SLO measurements—never request payloads, credentials, or tenant identifiers. Delivery is best-effort and does not block API responses. Leave the URL unset to disable outbound alerts. Keep webhook secrets in the hosting provider's secret manager.

The Operations Center displays SLO availability, p95/p99 latency, remaining error budget, and the slowest observed endpoints.

### Centralized structured logs with Loki

The API and worker emit newline-delimited JSON to stdout and optionally export the same redacted records through OTLP/HTTP Logs. Configure `OTEL_EXPORTER_OTLP_ENDPOINT` to the Collector base URL (for example, `https://collector.example.com`) or set the signal-specific `OTEL_EXPORTER_OTLP_LOGS_ENDPOINT`; the exporter appends `/v1/logs`. `OTEL_EXPORTER_OTLP_HEADERS` is an optional comma-separated set of collector authentication headers and must be stored as a hosting secret. `OTEL_LOG_EXPORT_INTERVAL_MS` defaults to 5,000 ms. Logs are batched, bounded in memory, retried best-effort, and flushed during graceful shutdown. A collector outage never blocks task execution or API responses; stdout remains available to the hosting provider.

The OpenTelemetry Collector sends OTLP logs to Loki. Grafana provisions the Loki data source and the Eleanor Ridge overview includes a centralized API/worker log panel. Loki stores chunks on the persistent `loki-data` volume and enforces seven-day retention. Resource labels are limited to service identity and environment; request IDs, task IDs, worker IDs, trace IDs, and other high-cardinality values remain structured metadata rather than index labels. Log records carry W3C trace and span IDs when available, allowing investigation to correlate a log record with Tempo traces. Search by service in LogQL, then filter structured metadata by trace ID when following a specific request.

The local Compose stack exposes Loki only on `127.0.0.1:3100`. Its local single-tenant configuration is intended for a private network; do not expose the Loki or OTLP endpoints publicly without authentication, TLS, network controls, and an appropriately secured multi-tenant deployment. Keep the hosting collector endpoint and headers in Render secret settings. The GitHub integration test starts Loki and Grafana, sends a synthetic OTLP log through the Collector, and verifies that it can be queried from Loki.
 These process-local measurements are diagnostic signals; production SLO enforcement should aggregate all replicas in an external telemetry backend and define alert routing/on-call ownership there.

## GitHub production release pipeline

The repository includes a manually triggered workflow at **Actions → Eleanor Ridge Production Release**. It only runs from `main` and uses the GitHub Environment named `production`. Configure environment protection rules (ideally required reviewers) before enabling production releases.

Add these as **environment secrets** under **Settings → Environments → production**:

| Secret | Purpose |
|---|---|
| `SUPABASE_DB_URL` | PostgreSQL connection URI for the intended Supabase project; use an SSL-enabled connection string and a supported direct/session-pooler endpoint. |
| `PRODUCTION_API_URL` | HTTPS base URL of the running API. |
| `PRODUCTION_TENANT_API_TOKEN` | At least 24 characters; its tenant credential must have `metrics:read`, `audit:read`, and `workers:read` scopes. |
| `RENDER_API_DEPLOY_HOOK_URL` | Secret deploy-hook URL for the Render API service. |
| `RENDER_WORKER_DEPLOY_HOOK_URL` | Secret deploy-hook URL for the Render worker service. |

The workflow uses the automatically provided `GITHUB_TOKEN` with package-write permission for GHCR; do not create or commit a personal access token for this purpose.

Release sequence:

1. Confirm a successful **Super Intelligence CI** run exists for the exact commit being released.
2. Validate that all production secrets exist without printing their values.
3. Generate ten timestamped Supabase CLI migrations directly from the reviewed SQL in `migrations/`.
4. Inspect remote migration history, apply pending migrations with Supabase CLI, and inspect the history again.
5. Build a non-root Node.js 22 container and publish immutable commit-SHA and `latest` tags to `ghcr.io/<owner>/<repository>`, including build provenance and an SBOM.
6. Run read-only HTTPS smoke checks against `/health`, authenticated `/v1/metrics`, and authenticated `/v1/security/audit`. The checks fail unless the API reports persistent Supabase pgvector and normalized queue storage.

### First production migration

Before the first release, reconcile the remote Supabase migration history with the database. If migrations were previously applied manually, inspect the actual schema and use the Supabase migration-repair procedure to mark only verified migrations as applied; do not blindly re-run non-idempotent migration 004. Review the migration list and take a database backup before the first production push.

### Runtime handoff

The published container is an immutable deployable artifact, not a hosting service. Configure the selected hosting provider to pull the GHCR image tagged with the commit SHA and run `node src/server.mjs`. Supply runtime-only environment variables such as `SUPABASE_URL`, `SUPABASE_SERVICE_ROLE_KEY`, and `TENANT_API_KEYS`; keep service-role credentials server-side. Configure `OPENAI_API_KEY` only if model-backed skills are enabled. Run workers separately from the same image with `node src/worker-entry.mjs` and a unique `WORKER_ID` per process.

The release workflow migrates Supabase, publishes the GHCR artifact, triggers the Render API and worker deploy hooks for the exact approved Git commit, waits for persistent API health, and runs authenticated smoke checks. Render builds from the linked Git commit using the repository Dockerfile; the GHCR image is retained as an immutable release artifact and is not the image source for the Blueprint services. A successful deploy-hook request means Render accepted the request, not that the worker is healthy; inspect the worker's deploy status and registration logs before sending production tasks.



## Worker observability and recovery signals

Migration `005_worker_observability.sql` creates the tenant-keyed `orchestration_worker_heartbeats` table. Each durable worker upserts its status, registered skills, last-seen timestamp, current task, last task outcome, startup time, and bounded runtime metadata. Heartbeats are emitted at registration, task transitions, and on the configurable interval `WORKER_HEARTBEAT_INTERVAL_MS` (default 15 seconds). The API classifies a heartbeat as stale when it is older than `WORKER_STALE_SECONDS` (default 60 seconds).

The authenticated `GET /v1/ops/workers` endpoint requires `workers:read` and returns tenant-scoped worker liveness, heartbeat age, current task, and online/busy/draining/stale counts. The authenticated `GET /v1/ops/queue` endpoint requires `metrics:read` and reports completed/failed throughput windows, oldest queued-task age, stalled tasks, expired leases, and the queue recovery policy. The authenticated `GET /v1/metrics` endpoint also reports the oldest queued task timestamp and age. The same-origin `/ops` dashboard displays these metrics and refreshes while open; its bearer token remains in tab memory and is not written to browser storage. Give monitoring credentials only the scopes they need; do not use a wildcard scope for read-only dashboards.

A stale heartbeat is an operational signal, not proof that a worker process is dead: transient network partitions or delayed database writes can also cause it. Alert on sustained staleness and inspect Render worker status/logs before manually restarting. Expired task leases are reconciled by the next eligible worker claim: retryable tasks receive a durable backoff deadline, while exhausted tasks are failed and dead-lettered. The queue lease and fencing-token checks remain the recovery authority; heartbeat status never grants ownership of a task or permits settlement. Migration `006_self_healing_queue.sql` persists retry eligibility in `retry_at` with exponential backoff and jitter capped at roughly one hour, retains terminal failures in tenant-scoped `orchestration_dead_letters`, and emits `task.retry_scheduled` / `task.dead_lettered` events. Expired leases follow the same retry/dead-letter policy. Workers coordinate tenant-scoped circuit breakers through PostgreSQL migration `008_distributed_circuit_breakers.sql`; replicas share failure counts and cooldown state, and an atomic expiring lease grants one half-open probe across the fleet. Skills may share a provider key (the built-in OpenAI skills share `openai`). Circuit-open tasks are lease-fenced back to the queue without consuming execution attempts. Configure `WORKER_CIRCUIT_FAILURE_THRESHOLD` (default 5) and `WORKER_CIRCUIT_RESET_MS` (default 30000).

## Render hosting integration

The repository root contains `render.yaml`, a Render Blueprint defining two Docker services in the Ohio region:

- **`eleanor-ridge-super-intelligence-api`**: public API, `/health` health check, graceful shutdown.
- **`eleanor-ridge-super-intelligence-worker`**: separate durable queue consumer running `node src/worker-entry.mjs`, with a longer shutdown grace period.

Both services use the checked-in Dockerfile and are configured with `autoDeployTrigger: off`. This is intentional: the GitHub production release workflow applies the reviewed database migrations first, then triggers the API and worker deploy hooks for the exact approved commit SHA, waits for the API to report persistent Supabase storage, and runs authenticated smoke checks. Do not turn on Render auto-deploy unless the migration-before-code release ordering is redesigned.

### One-time Render setup

1. In Render, choose **New → Blueprint** and connect `shimrana00-ux/autonomous-orchestrator` on `main`. Review the two proposed services and apply the Blueprint. This one-time Dashboard approval is required to provision the Render resources; the repository change alone does not create a Render account or services.
2. When prompted, configure these secret environment values on the API service:
   - `SUPABASE_URL`
   - `SUPABASE_SERVICE_ROLE_KEY`
   - `TENANT_API_KEYS`
   - `OPENAI_API_KEY` (optional; required for embedding and reasoning skills)
3. Configure the worker service with `SUPABASE_URL`, `SUPABASE_SERVICE_ROLE_KEY`, and optional `OPENAI_API_KEY`. The Blueprint supplies `TENANT_ID=eleanor-ridge` and a stable worker ID.
4. Create a tenant credential in `TENANT_API_KEYS` as a JSON array, for example:
   `[{"tenantId":"eleanor-ridge","token":"REPLACE_WITH_A_RANDOM_SECRET_OF_AT_LEAST_24_CHARACTERS","scopes":["*"]}]`
   Generate a unique high-entropy token; do not use the example string. The token used by the production release workflow must match a configured credential with `metrics:read`, `audit:read`, and `workers:read` scopes (or `*`). The release waits for at least one online/busy worker heartbeat and then verifies worker telemetry in the production smoke suite.
5. After each service is created, copy its secret **Deploy Hook** URL from that service's Settings → Deploy Hook page. Treat each URL as a password.
6. In GitHub, open **Settings → Environments → production**. Add the existing `SUPABASE_DB_URL`, `PRODUCTION_API_URL`, and `PRODUCTION_TENANT_API_TOKEN` secrets, plus `RENDER_API_DEPLOY_HOOK_URL` and `RENDER_WORKER_DEPLOY_HOOK_URL`. Protect this environment with required reviewers before running releases.

### Release and verification behavior

The production release workflow calls each Render deploy hook with the exact Git commit SHA in its `ref` parameter. Render's deploy-hook documentation confirms that this parameter requests deployment of the specified commit. The workflow then waits up to ten minutes for `/health` to report `supabase-pgvector` and `supabase-normalized-lease-queue`, and runs the authenticated metrics and audit smoke checks.

A successful hook request means Render accepted the deployment request; it is not by itself proof that the worker started. Confirm the worker's latest deploy is healthy and that its logs show worker registration in Render before sending production tasks. The API health/smoke checks do not independently inspect the worker process. For horizontal worker scaling, configure the Render worker instance count in the Render dashboard; for per-instance parallelism, set `WORKER_CONCURRENCY` on the worker service. A shared `WORKER_ID` prefix is safe because each process adds a random suffix.

The GitHub CI suite validates the Blueprint's YAML syntax, API/worker topology, Ohio region, disabled auto-deploy ordering, health path, worker command, and that Supabase secrets are referenced rather than hardcoded. CI does not provision a Render account, create services, or validate live secret values.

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
\n## Dead-letter operations\n\nThe authenticated `GET /v1/ops/dead-letters` endpoint lists only the caller tenant's retained failures. It supports bounded `limit` (1–200), `offset`, and exact `skill` / `failureClass` filters. The response intentionally omits stored task input; inspect a specific record through the service-side data tooling only when required and authorized. `POST /v1/ops/dead-letters/{id}/replay` accepts `{ "requestedBy": "operator-id" }` and creates a new queued task from the retained skill and input. It never mutates or deletes the original failed task or dead-letter record. Each replay creates a fresh task ID and idempotency key and emits `task.dead_letter_replayed`; the API also records an audit event. Grant `deadletters:read` for inspection and `deadletters:replay` separately for replay. Treat replay as an operational action: verify provider health and payload safety before invoking it.\n

## External telemetry: OpenTelemetry, Prometheus, Grafana, and alert history

The API can push cumulative OTLP/HTTP JSON metrics from every running API process to an OpenTelemetry Collector. Every process has a unique `service.instance.id`, so Prometheus retains distinct time series for each replica instead of scraping a load-balanced API URL and accidentally observing only one instance. The exporter sends request/error counters, per-route latency histograms, rolling SLO sample counts, and configured SLO targets every 15 seconds by default. It flushes once at startup and attempts a final flush during graceful shutdown. Export is disabled when no collector endpoint is configured; an unavailable collector is logged and does not block API responses.

### Start the persistent monitoring stack

Requires Docker Engine with the Compose plugin. Set a strong Grafana administrator password in the shell or secret manager, then start the stack:

```bash
export GF_SECURITY_ADMIN_PASSWORD='use-a-long-unique-secret'
docker compose -f docker-compose.observability.yml up -d
```

The stack contains:
- OpenTelemetry Collector: OTLP/gRPC on localhost port 4317 and OTLP/HTTP on localhost port 4318; Prometheus exporter on the private Compose network at port 9464.
- Prometheus: scrapes the Collector every 15 seconds and stores 30 days of metrics in the persistent `prometheus-data` volume.
- Alertmanager: retains alert state and silences in the persistent `alertmanager-data` volume for up to 120 hours.
- Grafana: provisioned Prometheus and Alertmanager data sources plus the Eleanor Ridge Enterprise Observability dashboard; its database and dashboard state use the persistent `grafana-data` volume.

The web interfaces bind to loopback only by default: Grafana `http://127.0.0.1:3000`, Prometheus `http://127.0.0.1:9090`, and Alertmanager `http://127.0.0.1:9093`. The OTLP receiver also binds to loopback on the host. Do not publish these ports directly to the public internet; use a private network, VPN, or authenticated reverse proxy for remote administration.

### Connect each API replica

For an API process running directly on the same host as Compose:

```bash
OTEL_EXPORTER_OTLP_ENDPOINT=http://127.0.0.1:4318
OTEL_METRIC_EXPORT_INTERVAL_MS=15000
```

For an API container attached to the Compose network, use `http://otel-collector:4318` instead. A remote hosting service must use a collector endpoint reachable through private networking or a TLS-protected endpoint; never expose an unauthenticated OTLP receiver publicly. Optional collector authentication headers belong in `OTEL_EXPORTER_OTLP_HEADERS` as a comma-separated list of key/value pairs, stored only in the host's secret manager. `OTEL_EXPORTER_OTLP_METRICS_ENDPOINT` can override the general endpoint and may include the full `/v1/metrics` path.

The API health response and authenticated metrics response expose exporter enabled state, instance ID, last successful export, and failure count. Check Prometheus `/targets` for the Collector scrape target and Grafana's provisioned dashboard for per-instance throughput, aggregated availability, 5xx rate, p50/p95 latency, active alerts, and the Prometheus alert-state timeline.

### Alert retention and notification routing

Prometheus evaluates the included Collector availability, server-error-rate, and availability-SLO rules. The `ALERTS` time series are retained with the Prometheus TSDB for 30 days and displayed in the Grafana alert-state timeline. Alertmanager state and silences persist for 120 hours. The default Alertmanager receiver is intentionally dashboard-only; configure an authenticated receiver in `observability/alertmanager.yml` before expecting external paging or webhook delivery. The API's existing optional `ALERT_WEBHOOK_URL` remains a separate best-effort SLO notification path and has process-local rate limiting.

### Operational boundaries

Prometheus retention is durable across container restarts because its TSDB uses a named volume, but it is not a backup. Back up the Docker volumes and protect Grafana/Prometheus/Alertmanager administration endpoints. The Collector and monitoring services are not automatically provisioned on Render by this repository change: configure a reachable collector endpoint in the Render API service's `OTEL_EXPORTER_OTLP_ENDPOINT` and secret headers as needed, or run the included Compose stack on infrastructure that can reach the API. GitHub Actions validates the configurations and OTLP payload behavior; it does not create a live monitoring server or provision production credentials.


## Worker-fleet telemetry

Durable worker processes use the same optional OTLP/HTTP collector settings as the API (`OTEL_EXPORTER_OTLP_ENDPOINT` or `OTEL_EXPORTER_OTLP_METRICS_ENDPOINT`, optional `OTEL_EXPORTER_OTLP_HEADERS`, and `OTEL_METRIC_EXPORT_INTERVAL_MS`). The Render Blueprint exposes the endpoint and headers as optional secrets on both API and worker services and sets the export interval to 15 seconds; configure the same reachable collector endpoint on both services. Each worker process exports under `service.name=eleanor-ridge-worker` with a unique `service.instance.id`; API and worker series therefore remain distinguishable while sharing the collector and Prometheus backend. Leave the endpoint unset to disable export without affecting task execution.

Worker telemetry includes task claims and completed/failed/deferred/unsupported/lease-lost outcomes, current in-flight tasks, queue-wait and execution-duration histograms, heartbeat successes/failures, lease-renewal failures, and provider circuit denials. Queue-wait duration is populated when the claimed task includes a valid `created_at` timestamp. Skill names are validated and bounded to 100 distinct labels per worker process; task IDs, tenant IDs, trace IDs, and worker IDs are not metric labels. These counters and histograms are process-local cumulative metrics and reset when a worker process restarts; use the durable worker heartbeat and queue endpoints for current fleet state and an external metrics backend for historical aggregation.


## Worker-fleet Grafana dashboard

The provisioned `Eleanor Ridge — Enterprise Observability` dashboard includes worker-fleet panels alongside API/SLO views. Use the **Worker replica** variable to isolate a process instance and the **Worker skill** variable to drill into bounded skill-level task counts. Panels cover in-flight slots, reporting replicas, failed tasks, lease-renewal failures, task throughput by replica/outcome, queue-wait p95, execution p95, heartbeat failures, skill throughput, and provider circuit denials. The worker counters are cumulative within each process lifetime; use `rate()`/`increase()` for throughput and event-rate views. Queue-wait samples are recorded only when the claimed task includes a valid creation timestamp. Skill labels are bounded to 100 distinct validated names per worker process; worker IDs, task IDs, tenant IDs, and trace IDs are never metric labels. Dashboard variables are sourced from Prometheus series and update as worker instances and skills report telemetry.


## Worker alerting, backlog thresholds, and secure escalation

Worker processes now publish queue-health and heartbeat metrics through the existing OTLP pipeline. Every 30 seconds each worker takes a tenant-scoped sample of the most recent 1,000 tasks, counts queued tasks in that sample, and records the oldest sampled queue age. Queue-depth and oldest-age gauges are duplicated across worker replicas by design; Prometheus alert expressions use `max()` so the same tenant queue is not multiplied by replica count. This is a bounded sample, not an exact unbounded queue count.

The worker alert rules cover:
- Any worker task failures over a five-minute window.
- Successful worker heartbeat timestamp older than 60 seconds, treated as critical.
- Repeated heartbeat persistence failures.
- At least 100 queued tasks in the bounded sample for five minutes.
- Oldest sampled queued task waiting more than five minutes.
- Worker lease-renewal failures.

### Enable authenticated external notifications

The default Compose stack remains dashboard-only and does not send external notifications. To opt into webhook escalation, create a local file containing only the complete HTTPS webhook URL. Keep the file outside Git, restrict its permissions, and never put the URL in a committed YAML file:

```bash
umask 077
printf '%s' 'https://your-approved-alert-endpoint.example/webhook' > /secure/path/alertmanager-webhook-url
export ALERTMANAGER_WEBHOOK_URL_FILE=/secure/path/alertmanager-webhook-url
docker compose -f docker-compose.observability.yml -f docker-compose.alerting.yml up -d
```

The alerting overlay mounts that file read-only at `/run/secrets/alertmanager_webhook_url`; Alertmanager reads the URL from the secret file and disables HTTP redirects. Only critical alerts are sent to the secure webhook. Warning alerts remain visible in Grafana/Alertmanager without paging. Critical notifications are grouped, send resolved notifications, and repeat every 15 minutes while firing; warning alerts remain dashboard-only with a four-hour repeat interval. The receiving endpoint must accept Alertmanager's standard webhook JSON envelope and should deduplicate repeated deliveries.

Use the default `docker-compose.observability.yml` command when no external receiver is approved. Do not expose the webhook URL in shell history, CI output, screenshots, or logs. Rotate the endpoint secret if it is disclosed. GitHub Actions validates the routing configuration and the Alertmanager config parser; it does not send a live notification or provision a production paging destination.

Queue thresholds are initial operational defaults, not universal SLOs. Tune the 100-task / five-minute queue thresholds against expected workload and worker concurrency before production paging. The queue sample is capped at 1,000 recent task records; very large backlogs can exceed that cap, so add a dedicated aggregate database counter if exact total backlog accounting becomes a production requirement.


## Distributed tracing with OpenTelemetry and Tempo

The API and durable workers emit W3C-correlated spans through the OTLP/HTTP traces signal. Configure `OTEL_EXPORTER_OTLP_ENDPOINT=http://127.0.0.1:4318` when the process runs on the same host as the Compose stack, or use `http://otel-collector:4318` from a container on the private Compose network. A traces-specific `OTEL_EXPORTER_OTLP_TRACES_ENDPOINT` overrides the generic endpoint; optional collector headers use `OTEL_EXPORTER_OTLP_HEADERS`. Trace export is disabled when no endpoint is configured and is best-effort: collector outages do not block API requests or worker execution.

The API creates an HTTP server span and returns the W3C `traceparent` response header plus `x-trace-id`. When a task is enqueued, its trace ID and API span ID are persisted on the task row. Migration `010_trace_parent_span.sql` adds the validated `trace_parent_span_id` column; apply all ordered migrations before deploying the updated API and worker. The worker creates a task-processing span with the persisted API span as its parent. OpenAI-compatible embeddings and chat calls create client spans nested beneath the worker task span (or API span for synchronous API calls) and propagate their own `traceparent` header downstream.

The exporter batches up to 256 spans per request, keeps a bounded in-memory queue (2,048 spans by default), retries failed batches on the next interval, and reports dropped spans in the runtime tracing status. Set `OTEL_TRACE_EXPORT_INTERVAL_MS` to tune the export interval (1–60 seconds). Shutdown attempts to flush remaining spans. Trace attributes include route templates, operation names, model names, task IDs, and worker IDs; prompts, completion content, API keys, request bodies, and tenant identifiers are deliberately excluded. Do not add secrets, personal data, or raw task input to span attributes.

The OpenTelemetry Collector accepts OTLP traces on the same private receiver as metrics and forwards them to Grafana Tempo. Tempo stores traces on the persistent `tempo-data` volume with a seven-day block retention policy. The local single-tenant Tempo config disables tenant authentication because the receiver and query API are restricted to the private Compose network and localhost-only host binding; Grafana provisions a Tempo data source and the Eleanor Ridge overview includes a distributed execution traces panel. Tempo's query API is exposed on localhost port 3200 for local investigation. Do not expose the collector's unauthenticated OTLP receiver or Tempo query endpoint publicly; production deployments must enable tenant authentication and TLS, apply network controls, and configure matching tenant headers.

Start the complete stack with:

```bash
export GF_SECURITY_ADMIN_PASSWORD='use-a-long-unique-secret'
docker compose -f docker-compose.observability.yml up -d
```

The observability integration test starts Tempo, posts a synthetic OTLP trace through the Collector, queries the trace from Tempo, and verifies the trace and parent-span identifiers. This validates the local pipeline, not a live production deployment or a production trace retention/backup policy. Back up the `tempo-data` volume according to the deployment's recovery objectives.

Autoscaling safety note: each control-loop decision changes at most one worker slot. Queue pressure must be observed twice before scale-up; idle capacity must be observed repeatedly before scale-down. Worker leases remain the authority for task ownership during all scaling transitions.
