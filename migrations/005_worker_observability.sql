-- Durable, tenant-scoped worker liveness and operational telemetry.
create table if not exists public.orchestration_worker_heartbeats (
  tenant_id text not null,
  worker_id text not null,
  status text not null default 'online' check (status in ('online','busy','draining')),
  skills text[] not null default '{}',
  last_seen_at timestamptz not null default now(),
  started_at timestamptz not null default now(),
  current_task_id text,
  last_task_id text,
  last_task_outcome text,
  metadata jsonb not null default '{}'::jsonb,
  primary key (tenant_id, worker_id)
);
create index if not exists orchestration_worker_heartbeats_liveness_idx
  on public.orchestration_worker_heartbeats (tenant_id, last_seen_at desc);
alter table public.orchestration_worker_heartbeats enable row level security;
revoke all on public.orchestration_worker_heartbeats from anon, authenticated;
grant all on public.orchestration_worker_heartbeats to service_role;
