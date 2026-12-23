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
abort "Worker must start the durable worker entrypoint" unless worker["dockerCommand"] == "node src/worker-entry.mjs"
abort "Worker tenant must be Eleanor Ridge" unless worker.fetch("envVars").any? { |entry| entry["key"] == "TENANT_ID" && entry["value"] == "eleanor-ridge" }
puts "Render Blueprint passed: API, worker, secret references, health check, deployment ordering, and Ohio region."
RUBY
