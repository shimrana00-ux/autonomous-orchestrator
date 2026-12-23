# Eleanor Ridge Super Intelligence

A modular, testable foundation for persistent multi-agent orchestration and semantic memory.

## Current capabilities

- Capability-aware agent assignment (workers only receive skills they explicitly support).
- Dependency-aware task scheduling with bounded concurrency.
- Retry limits and terminal failure propagation.
- Deadlock protection: unresolved dependencies and unstaffed skills become blocked instead of spinning forever.
- Semantic vector similarity and configurable deduplication decisions.
- Brand-isolated memory search.
- Supabase PostgreSQL + pgvector semantic-memory persistence.\n- Versioned Supabase JSONB snapshots for agent registrations, tasks, and execution events, with restart recovery and per-transition persistence.
- OpenAI-compatible embedding adapter.
- Authenticated HTTP API for health checks, memory writes/search, agent registration, task scheduling/execution, skill discovery, and event inspection.
- Request-body limits and structured input validation on API write/dispatch routes.
- Automated Node.js tests and GitHub Actions CI.

## Quick start

Requires Node.js 20+.

```bash
npm install
npm run check
npm test
```

For local in-memory health checks:

```bash
npm start
curl http://localhost:8787/health
```

Configure the service before production use:

- `SUPER_INTELLIGENCE_API_KEY`: required in production.
- `OPENAI_API_KEY`: enables query/write embeddings and model reasoning skills.
- `EMBEDDING_MODEL`: defaults to `text-embedding-3-small`.
- `CHAT_MODEL`: defaults to `gpt-4.1-mini`.
- `SUPABASE_URL` and `SUPABASE_SERVICE_ROLE_KEY`: enables persistent pgvector storage.
- `PORT`: defaults to 8787.

Apply `migrations/001_pgvector.sql` and `migrations/002_orchestration_state.sql` to a Supabase project before enabling persistent memory and orchestration state. The vector migration uses 1,536-dimensional embeddings; use a matching embedding model/output dimension. With Supabase configured, agents, tasks, and events are saved as a versioned JSONB snapshot in `orchestration_state`; interrupted running tasks are re-queued on restore when retry attempts remain. Without Supabase, orchestration state remains process-local.

## API

- `GET /health` — service status and active storage mode.
- `POST /v1/memories` — upsert a memory with an embedding or configured embedding provider.
- `POST /v1/memories/search` — semantic search by query and brand.
- `GET /v1/skills` — list built-in skills.
- `POST /v1/agents`, `GET /v1/agents` — register and inspect capability-scoped workers.
- `POST /v1/tasks`, `GET /v1/tasks`, `POST /v1/tasks/run` — enqueue, inspect, and execute dependency-aware tasks.
- `GET /v1/events` — inspect the execution event log.
- `GET /v1/metrics` — inspect live task-state counts, agent activity, registered skills, and storage mode.

Authenticated endpoints require `Authorization: Bearer <SUPER_INTELLIGENCE_API_KEY>`. Without Supabase, memory and orchestration state are ephemeral. The authenticated metrics endpoint reports the active storage modes and live task/agent counts; it is operational telemetry, not durable monitoring. Production should use Supabase and keep the service-role key server-side only.

## Operations

See [docs/OPERATIONS.md](docs/OPERATIONS.md) for deployment prerequisites, storage-mode limits, monitoring guidance, and the release checklist.

## Important boundaries

This repository provides an execution foundation, not a self-modifying unrestricted agent. Skills are explicitly registered code; the coordinator does not execute arbitrary model-generated code. Provider credentials, database provisioning, deployment, and external model connections must be configured separately.

## License

MIT.
