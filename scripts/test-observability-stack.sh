#!/usr/bin/env bash
set -euo pipefail

ruby - <<'RUBY'
require "yaml"
paths = %w[
  observability/otel-collector.yaml
  observability/prometheus.yml
  observability/alerts.yml
  observability/alertmanager.yml
  observability/grafana/provisioning/datasources/datasources.yml
  observability/grafana/provisioning/dashboards/dashboards.yml
  docker-compose.observability.yml
]
parsed = paths.to_h { |path| [path, YAML.safe_load_file(path, aliases: true)] }
collector = parsed.fetch("observability/otel-collector.yaml")
abort "OTLP receiver must expose HTTP and gRPC" unless collector.dig("receivers", "otlp", "protocols").keys.sort == %w[grpc http]
abort "Collector must export Prometheus metrics" unless collector.dig("exporters", "prometheus", "endpoint") == "0.0.0.0:9464"
prometheus = parsed.fetch("observability/prometheus.yml")
abort "Prometheus must scrape the collector" unless prometheus.dig("scrape_configs", 0, "static_configs", 0, "targets").include?("otel-collector:9464")
abort "Prometheus must load alert rules" unless prometheus.fetch("rule_files").include?("/etc/prometheus/alerts.yml")
compose = parsed.fetch("docker-compose.observability.yml")
%w[otel-collector prometheus alertmanager grafana].each do |service|
  abort "Missing observability service: #{service}" unless compose.fetch("services").key?(service)
end
%w[prometheus-data alertmanager-data grafana-data].each do |volume|
  abort "Missing persistent volume: #{volume}" unless compose.fetch("volumes").key?(volume)
end
puts "Observability YAML passed: OTLP receivers, Prometheus pipeline, alert rules, Grafana, Alertmanager, and persistent volumes."
RUBY

node --input-type=module <<'NODE'
import fs from "node:fs";
const dashboard=JSON.parse(fs.readFileSync("observability/grafana/dashboards/eleanor-ridge-overview.json","utf8"));
if(dashboard.uid!=="eleanor-ridge-observability")throw new Error("Grafana dashboard UID missing");
const titles=dashboard.panels.map(panel=>panel.title);
for(const title of ["API requests / second","5xx error rate","Aggregated rolling availability","p95 API latency","Active alerts and recent state"])if(!titles.includes(title))throw new Error("Missing Grafana panel: "+title);
if(!dashboard.panels.some(panel=>panel.type==="alertlist"))throw new Error("Grafana active alert panel missing");
if(!dashboard.panels.some(panel=>panel.type==="state-timeline"&&panel.title.includes("30 days")))throw new Error("Grafana alert state history panel missing");
console.log("Grafana dashboard passed: request rate, errors, availability, latency, and active alert state.");
NODE

if docker compose version >/dev/null 2>&1; then
  GF_SECURITY_ADMIN_PASSWORD=ci-only-observability-test docker compose -f docker-compose.observability.yml config --quiet
  echo "Docker Compose observability stack configuration passed."
else
  echo "Docker Compose plugin unavailable; YAML and dashboard structure checks completed."
fi
