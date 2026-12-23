#!/usr/bin/env bash
set -euo pipefail
ruby - <<'RUBY'
require "yaml"
blueprint = YAML.load_file("render.yaml")
services = blueprint.fetch("services")
abort "Expected exactly one API and one worker service" unless services.length == 2
api = services.find { |service| service["type"] == "web" }
worker = services.find { |service| service["type"] == "worker" }
abort "Missing API service" unless api
abort "Missing worker service" unless worker
[api, worker].each do |service|
  abort "Services must use Docker runtime" unless service["runtime"] == "docker"
  abort "Services must deploy from main" unless service["branch"] == "main"
  abort "Services must disable automatic deployment; release workflow controls order" unless service["autoDeployTrigger"] == "off"
  abort "Services must use the Ohio region" unless service["region"] == "ohio"
  vars = service.fetch("envVars").to_h { |entry| [entry.fetch("key"), entry] }
  %w[SUPABASE_URL SUPABASE_SERVICE_ROLE_KEY].each do |key|
    abort "#{service["name"]} must request secret #{key}" unless vars.dig(key, "sync") == false
    abort "#{service["name"]} must not hardcode #{key}" if vars.dig(key, "value")
  end
end
abort "API health check must use /health" unless api["healthCheckPath"] == "/health"
abort "API must request tenant API credentials as a secret" unless api.fetch("envVars").any? { |entry| entry["key"] == "TENANT_API_KEYS" && entry["sync"] == false }
abort "API must expose optional OTLP endpoint as a secret setting" unless api.fetch("envVars").any? { |entry| entry["key"] == "OTEL_EXPORTER_OTLP_ENDPOINT" && entry["sync"] == false }
abort "API must expose OTLP collector headers as a secret setting" unless api.fetch("envVars").any? { |entry| entry["key"] == "OTEL_EXPORTER_OTLP_HEADERS" && entry["sync"] == false }
abort "API must configure bounded OTLP log export cadence" unless api.fetch("envVars").any? { |entry| entry["key"] == "OTEL_LOG_EXPORT_INTERVAL_MS" && entry["value"] == "5000" }
abort "Worker must start the durable worker entrypoint" unless worker["dockerCommand"] == "node src/worker-entry.mjs"
worker_vars = worker.fetch("envVars").to_h { |entry| [entry.fetch("key"), entry] }
abort "Worker tenant must be Eleanor Ridge" unless worker_vars.dig("TENANT_ID", "value") == "eleanor-ridge"
abort "Worker heartbeat interval must be configured" unless worker_vars.dig("WORKER_HEARTBEAT_INTERVAL_MS", "value") == "15000"
abort "Worker concurrency must default conservatively to one slot" unless worker_vars.dig("WORKER_CONCURRENCY", "value") == "1"
abort "Worker must expose OTLP endpoint as a secret setting" unless worker_vars.dig("OTEL_EXPORTER_OTLP_ENDPOINT", "sync") == false
abort "Worker must expose OTLP collector headers as a secret setting" unless worker_vars.dig("OTEL_EXPORTER_OTLP_HEADERS", "sync") == false
abort "Worker metrics export interval must be configured" unless worker_vars.dig("OTEL_METRIC_EXPORT_INTERVAL_MS", "value") == "15000"
abort "Worker must configure bounded OTLP log export cadence" unless worker_vars.dig("OTEL_LOG_EXPORT_INTERVAL_MS", "value") == "5000"
api_vars = api.fetch("envVars").to_h { |entry| [entry.fetch("key"), entry] }
abort "API stale-worker threshold must be configured" unless api_vars.dig("WORKER_STALE_SECONDS", "value") == "60"
puts "Render Blueprint passed: API, worker, secret references, health check, worker heartbeat cadence, OTLP worker telemetry, stale threshold, deployment ordering, and Ohio region."
RUBY
