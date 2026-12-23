-- Durable orchestration snapshot. The private service role is the only intended writer.
create table if not exists public.orchestration_state (
  id text primary key check (id = 'primary'),
  state jsonb not null,
  updated_at timestamptz not null default now()
);
alter table public.orchestration_state enable row level security;
revoke all on table public.orchestration_state from anon, authenticated;
grant all on table public.orchestration_state to service_role;
