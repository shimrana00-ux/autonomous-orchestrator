#!/usr/bin/env bash
set -euo pipefail
OUT_DIR="${1:-supabase/migrations}"
ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
mkdir -p "$OUT_DIR"
versions=(20261222000100 20261222000200 20261222000300 20261222000400 20261223000100 20261223000200 20261223000300 20261223000400 20261223000500 20261223000600)
sources=(001_pgvector.sql 002_orchestration_state.sql 003_normalized_queue.sql 004_tenant_security.sql 005_worker_observability.sql 006_self_healing_queue.sql 007_dead_letter_replay.sql 008_distributed_circuit_breakers.sql 009_distributed_trace_context.sql 010_trace_parent_span.sql)
for existing in "$OUT_DIR"/*.sql; do
  [[ -e "$existing" ]] || continue
  allowed=0
  for index in "${!sources[@]}"; do
    if [[ "$(basename "$existing")" == "${versions[$index]}_${sources[$index]}" ]]; then allowed=1; break; fi
  done
  if [[ "$allowed" != 1 ]]; then echo "Unexpected SQL migration in output directory: $(basename "$existing")" >&2; exit 1; fi
done
for index in "${!sources[@]}"; do
  source="$ROOT/migrations/${sources[$index]}"
  target="$OUT_DIR/${versions[$index]}_${sources[$index]}"
  test -s "$source"
  cp "$source" "$target"
  cmp -s "$source" "$target"
done
printf 'Prepared %s ordered Supabase migrations.\n' "${#sources[@]}"
