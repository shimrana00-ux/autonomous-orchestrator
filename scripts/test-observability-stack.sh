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
for(const title of ["API requests / second","5xx error rate","Aggregated rolling availability","p95 API latency","Active alerts and recent state","Alert firing history (Prometheus retention: 30 days)"])if(!titles.includes(title))throw new Error("Missing Grafana panel: "+title);
if(!dashboard.panels.some(panel=>panel.type==="alertlist"))throw new Error("Grafana active alert panel missing");
if(!dashboard.panels.some(panel=>panel.type==="state-timeline"))throw new Error("Grafana alert state history panel missing");
const workerPanels=["Worker slots currently in flight","Worker replicas reporting","Task failures / 5m","Lease renewal failures / 5m","Worker task throughput by replica and outcome","Queue wait latency p95 by replica","Execution latency p95 by replica","Worker heartbeat failure rate","Task throughput by skill and outcome","Provider circuit denials by replica"];
for(const title of workerPanels)if(!titles.includes(title))throw new Error("Missing worker-fleet panel: "+title);
for(const name of ["worker","skill"])if(!dashboard.templating.list.some(variable=>variable.name===name&&variable.type==="query"))throw new Error("Missing worker dashboard filter: "+name);
for(const panel of dashboard.panels.filter(panel=>panel.title.includes("Worker")||panel.title.includes("worker")||panel.title.includes("Task throughput")||panel.title.includes("Queue wait")||panel.title.includes("Execution latency")||panel.title.includes("Provider circuit")||panel.title.includes("Lease renewal")))if(panel.targets?.some(target=>!target.expr.includes("service_instance_id")&&!target.expr.includes("skill")))throw new Error("Worker panel missing replica or skill dimension: "+panel.title);
console.log("Grafana dashboard passed: API and worker-fleet panels, replica/skill filters, latency, throughput, heartbeat, circuit, and alert history.");
NODE

if ! docker compose version >/dev/null 2>&1; then
  echo "Docker Compose plugin unavailable; static configuration checks completed."
  exit 0
fi

export GF_SECURITY_ADMIN_PASSWORD="ci-only-observability-test"
compose=(docker compose -p er-observability-ci -f docker-compose.observability.yml)
cleanup(){ "${compose[@]}" down -v --remove-orphans >/dev/null 2>&1 || true; }
trap cleanup EXIT
"${compose[@]}" config --quiet
"${compose[@]}" up -d

wait_url(){
  local url="$1" label="$2"
  for _ in $(seq 1 60); do
    if curl --silent --fail "$url" >/dev/null; then echo "$label ready"; return 0; fi
    sleep 2
  done
  "${compose[@]}" logs >&2
  echo "$label did not become ready" >&2
  return 1
}
wait_url "http://127.0.0.1:9090/-/ready" "Prometheus"
wait_url "http://127.0.0.1:9093/-/ready" "Alertmanager"
wait_url "http://127.0.0.1:3000/api/health" "Grafana"

dashboard_ready=0
for _ in $(seq 1 30); do
  if curl --silent --fail --user "admin:$GF_SECURITY_ADMIN_PASSWORD" "http://127.0.0.1:3000/api/dashboards/uid/eleanor-ridge-observability" >/tmp/er-grafana-dashboard.json; then dashboard_ready=1; break; fi
  sleep 2
done
if [[ "$dashboard_ready" != 1 ]]; then echo "Grafana dashboard was not provisioned." >&2; exit 1; fi
node --input-type=module -e 'import fs from "node:fs";const d=JSON.parse(fs.readFileSync("/tmp/er-grafana-dashboard.json","utf8"));if(d.dashboard?.uid!=="eleanor-ridge-observability")process.exit(1);'

node --input-type=module > /tmp/er-otlp-fixture.json <<'NODE'
const now=(BigInt(Date.now())*1000000n).toString();
const start=(BigInt(Date.now()-1000)*1000000n).toString();
const attributes=[{key:"scope",value:{stringValue:"all"}},{key:"http.request.method",value:{stringValue:"GET"}},{key:"http.route",value:{stringValue:"/ci/telemetry"}}];
const point={attributes,startTimeUnixNano:start,timeUnixNano:now,asInt:"7"};
process.stdout.write(JSON.stringify({resourceMetrics:[{resource:{attributes:[{key:"service.name",value:{stringValue:"eleanor-ridge-super-intelligence"}},{key:"service.instance.id",value:{stringValue:"ci-telemetry"}},{key:"deployment.environment.name",value:{stringValue:"ci"}}]},scopeMetrics:[{scope:{name:"ci"},metrics:[{name:"eleanor_http_requests",description:"CI telemetry pipeline verification",unit:"{request}",sum:{dataPoints:[point],aggregationTemporality:2,isMonotonic:true}}]}]}]}));
NODE
curl --silent --show-error --fail -H "content-type: application/json" --data-binary @/tmp/er-otlp-fixture.json http://127.0.0.1:4318/v1/metrics >/dev/null

query_metric(){
  curl --silent --fail --get --data-urlencode 'query=eleanor_http_requests_total{service_instance_id="ci-telemetry",scope="all"}' http://127.0.0.1:9090/api/v1/query
}
ready=0
for _ in $(seq 1 30); do
  if query_metric >/tmp/er-prometheus-query.json 2>/dev/null && node --input-type=module -e 'import fs from "node:fs";const r=JSON.parse(fs.readFileSync("/tmp/er-prometheus-query.json","utf8"));process.exit(r.data?.result?.some(x=>x.value?.[1]==="7")?0:1)' 2>/dev/null; then ready=1; break; fi
  sleep 2
done
if [[ "$ready" != 1 ]]; then "${compose[@]}" logs >&2; echo "OTLP metrics did not arrive in Prometheus." >&2; exit 1; fi
echo "OTLP-to-Prometheus integration passed: per-instance resource attributes and counter values exported."

"${compose[@]}" restart prometheus >/dev/null
wait_url "http://127.0.0.1:9090/-/ready" "Prometheus after restart"
ready=0
for _ in $(seq 1 20); do
  if query_metric >/tmp/er-prometheus-query.json 2>/dev/null && node --input-type=module -e 'import fs from "node:fs";const r=JSON.parse(fs.readFileSync("/tmp/er-prometheus-query.json","utf8"));process.exit(r.data?.result?.some(x=>x.value?.[1]==="7")?0:1)' 2>/dev/null; then ready=1; break; fi
  sleep 2
done
if [[ "$ready" != 1 ]]; then echo "Prometheus metric did not survive a service restart." >&2; exit 1; fi
echo "Prometheus persistence integration passed: metrics survive a Prometheus container restart."
