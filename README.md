# Eleanor Ridge Super Intelligence

A modular, testable foundation for persistent multi-agent orchestration and semantic memory.

## Current capabilities

- Capability-aware agent assignment (workers only receive skills they explicitly support).
- Dependency-aware task scheduling with bounded concurrency.
- Retry limits and terminal failure propagation.
- Deadlock protection: unresolved dependencies and unstaffed skills become blocked instead of spinning forever.
- Semantic vector similarity and configurable deduplication decisions.
- Brand-isolated memory search.
- Supabase PostgreSQL + pgvector persistence adapter.
- OpenAI-compatible embedding adapter.
- HTTP API for health checks, memory writes, and semantic search.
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
- `EMBEDDING_MODEL`: defaults to `text-embedding-3-small`.\n- `CHAT_MODEL`: defaults to `gpt-4.1-mini`.
- `SUPABASE_URL` and `SUPABASE_SERVICE_ROLE_KEY`: enables persistent pgvector storage.
- `PORT`: defaults to 8787.

Apply `migrations/001_pgvector.sql` to a Supabase project before enabling persistent storage. The migration currently uses 1,536-dimensional embeddings; use a matching embedding model/output dimension.

## API

- `GET /health` — service status and active storage mode.
- `POST /v1/memories` — upsert a memory with an embedding or configured embedding provider.
- `POST /v1/memories/search` — semantic search by query and brand.\n- `GET /v1/skills` — list built-in skills.\n- `POST /v1/agents`, `GET /v1/agents` — register and inspect capability-scoped workers.\n- `POST /v1/tasks`, `GET /v1/tasks`, `POST /v1/tasks/run` — enqueue, inspect, and execute dependency-aware tasks.\n- `GET /v1/events` — inspect the execution event log.

Authenticated endpoints require `Authorization: Bearer <SUPER_INTELLIGENCE_API_KEY>`. In-memory mode is for local development and loses records on restart. Production should use Supabase and keep the service-role key server-side only.

## Important boundaries

This repository provides an execution foundation, not a self-modifying unrestricted agent. Skills are explicitly registered code; the coordinator does not execute arbitrary model-generated code. Provider credentials, database provisioning, deployment, and external model connections must be configured separately.

## License

MIT.
