#!/usr/bin/env bash
set -euo pipefail

ruby - <<'RUBY'
require "yaml"
paths = %w[
  observability/otel-collector.yaml
  observability/tempo.yaml
  observability/loki.yaml
  observability/prometheus.yml
  observability/alerts.yml
  observability/alertmanager.yml
  observability/alertmanager-notifications.yml
  docker-compose.alerting.yml
  observability/grafana/provisioning/datasources/datasources.yml
  observability/grafana/provisioning/dashboards/dashboards.yml
  docker-compose.observability.yml
]
parsed = paths.to_h { |path| [path, YAML.safe_load_file(path, aliases: true)] }
collector = parsed.fetch("observability/otel-collector.yaml")
abort "OTLP receiver must expose HTTP and gRPC" unless collector.dig("receivers", "otlp", "protocols").keys.sort == %w[grpc http]
abort "Collector must export Prometheus metrics" unless collector.dig("exporters", "prometheus", "endpoint") == "0.0.0.0:9464"
abort "Collector must export traces to Tempo over OTLP/HTTP" unless collector.dig("exporters", "otlphttp/tempo", "endpoint") == "http://tempo:4318"
abort "Collector must have a traces pipeline" unless collector.dig("service", "pipelines", "traces", "receivers") == ["otlp"] && collector.dig("service", "pipelines", "traces", "exporters").include?("otlphttp/tempo")
abort "Collector must export OTLP logs to Loki" unless collector.dig("exporters", "otlphttp/loki", "endpoint") == "http://loki:3100/otlp" && collector.dig("service", "pipelines", "logs", "receivers") == ["otlp"] && collector.dig("service", "pipelines", "logs", "exporters").include?("otlphttp/loki")
tempo = parsed.fetch("observability/tempo.yaml")
abort "Local Tempo must explicitly use single-tenant mode behind localhost/private-network bindings" unless tempo["auth_enabled"] == false
abort "Tempo must expose its HTTP query API" unless tempo.dig("server", "http_listen_port") == 3200
abort "Tempo must use persistent local trace storage" unless tempo.dig("storage", "trace", "backend") == "local" && tempo.dig("storage", "trace", "wal", "path") == "/var/tempo/wal"
datasources = parsed.fetch("observability/grafana/provisioning/datasources/datasources.yml").fetch("datasources")
abort "Grafana Tempo data source must be provisioned" unless datasources.any? { |source| source["uid"] == "tempo" && source["type"] == "tempo" && source["url"] == "http://tempo:3200" }
abort "Grafana Loki data source must be provisioned" unless datasources.any? { |source| source["uid"] == "loki" && source["type"] == "loki" && source["url"] == "http://loki:3100" }
loki = parsed.fetch("observability/loki.yaml")
abort "Loki must use persistent filesystem storage" unless loki.dig("common", "storage", "filesystem", "chunks_directory") == "/loki/chunks"
abort "Loki must enforce seven-day retention" unless loki.dig("limits_config", "retention_period") == "168h" && loki.dig("compactor", "retention_enabled") == true
abort "Loki must disable analytics reporting" unless loki.dig("analytics", "reporting_enabled") == false
prometheus = parsed.fetch("observability/prometheus.yml")
abort "Prometheus must scrape the collector" unless prometheus.dig("scrape_configs", 0, "static_configs", 0, "targets").include?("otel-collector:9464")
abort "Prometheus must load alert rules" unless prometheus.fetch("rule_files").include?("/etc/prometheus/alerts.yml")
notifications = parsed.fetch("observability/alertmanager-notifications.yml")
notification_routes = notifications.dig("route", "routes") || []
abort "Critical alerts must route to secure webhook" unless notification_routes.any? { |route| route["receiver"] == "secure-webhook" && route["matchers"].to_a.include?('severity="critical"') }
abort "Warning alerts must retain dashboard routing" unless notification_routes.any? { |route| route["receiver"] == "dashboard-only" && route["matchers"].to_a.include?('severity="warning"') }
webhook = notifications.fetch("receivers").find { |receiver| receiver["name"] == "secure-webhook" }&.dig("webhook_configs", 0)
abort "Secure webhook must read its URL from a mounted secret file" unless webhook&.fetch("url_file", nil) == "/run/secrets/alertmanager_webhook_url"
abort "Resolved alerts must be delivered" unless webhook&.fetch("send_resolved", false) == true
alerting_overlay = parsed.fetch("docker-compose.alerting.yml")
abort "Alerting overlay must mount a caller-provided secret file" unless alerting_overlay.dig("services", "alertmanager", "volumes").any? { |mount| mount.include?("ALERTMANAGER_WEBHOOK_URL_FILE") }
rules = parsed.fetch("observability/alerts.yml").fetch("groups").flat_map { |group| group.fetch("rules") }.map { |rule| rule.fetch("alert") }
%w[EleanorRidgeWorkerTaskFailures EleanorRidgeWorkerHeartbeatStale EleanorRidgeWorkerHeartbeatFailures EleanorRidgeWorkerQueueBacklog EleanorRidgeWorkerQueueWaitCritical EleanorRidgeWorkerLeaseRenewalFailures].each do |name|
  abort "Missing worker alert rule: #{name}" unless rules.include?(name)
end
compose = parsed.fetch("docker-compose.observability.yml")
%w[otel-collector tempo loki prometheus alertmanager grafana].each do |service|
  abort "Missing observability service: #{service}" unless compose.fetch("services").key?(service)
end
%w[tempo-data loki-data prometheus-data alertmanager-data grafana-data].each do |volume|
  abort "Missing persistent volume: #{volume}" unless compose.fetch("volumes").key?(volume)
end
puts "Observability YAML passed: OTLP logs/traces/metrics pipelines, Loki, Prometheus, alert rules, Grafana, Alertmanager, and persistent volumes."
RUBY

node --input-type=module <<'NODE'
import fs from "node:fs";
const dashboard=JSON.parse(fs.readFileSync("observability/grafana/dashboards/eleanor-ridge-overview.json","utf8"));
if(dashboard.uid!=="eleanor-ridge-observability")throw new Error("Grafana dashboard UID missing");
if(!dashboard.panels.some(panel=>panel.type==="traces"&&panel.title==="Distributed execution traces"&&panel.datasource?.uid==="tempo"))throw new Error("Tempo distributed trace panel missing");
if(!dashboard.panels.some(panel=>panel.type==="logs"&&panel.title==="Centralized API and worker logs"&&panel.datasource?.uid==="loki"))throw new Error("Loki centralized logs panel missing");
const titles=dashboard.panels.map(panel=>panel.title);
for(const title of ["API requests / second","5xx error rate","Aggregated rolling availability","p95 API latency","Active alerts and recent state","Alert firing history (Prometheus retention: 30 days)"])if(!titles.includes(title))throw new Error("Missing Grafana panel: "+title);
if(!dashboard.panels.some(panel=>panel.type==="alertlist"))throw new Error("Grafana active alert panel missing");
if(!dashboard.panels.some(panel=>panel.type==="state-timeline"))throw new Error("Grafana alert state history panel missing");
const workerPanels=["Worker slots currently in flight","Worker replicas reporting","Task failures / 5m","Lease renewal failures / 5m","Worker task throughput by replica and outcome","Queue wait latency p95 by replica","Execution latency p95 by replica","Worker heartbeat failure rate","Task throughput by skill and outcome","Provider circuit denials by replica"];
for(const title of workerPanels)if(!titles.includes(title))throw new Error("Missing worker-fleet panel: "+title);
for(const name of ["worker","skill"])if(!dashboard.templating.list.some(variable=>variable.name===name&&variable.type==="query"))throw new Error("Missing worker dashboard filter: "+name);
for(const panel of dashboard.panels.filter(panel=>panel.type!=="logs"&&(panel.title.includes("Worker")||panel.title.includes("worker")||panel.title.includes("Task throughput")||panel.title.includes("Queue wait")||panel.title.includes("Execution latency")||panel.title.includes("Provider circuit")||panel.title.includes("Lease renewal"))))if(panel.targets?.some(target=>!target.expr.includes("service_instance_id")&&!target.expr.includes("skill")))throw new Error("Worker panel missing replica or skill dimension: "+panel.title);
console.log("Grafana dashboard passed: API and worker-fleet panels, Loki logs, Tempo traces, replica/skill filters, latency, throughput, heartbeat, circuit, and alert history.");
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
alerting_secret="$(mktemp)"
printf '%s' 'https://alerts.example.invalid/ci' > "$alerting_secret"
  chmod 644 "$alerting_secret"
ALERTMANAGER_WEBHOOK_URL_FILE="$alerting_secret" docker compose -p er-alerting-config-ci -f docker-compose.observability.yml -f docker-compose.alerting.yml config --quiet
docker run --rm --entrypoint=/bin/amtool -v "$PWD/observability/alertmanager-notifications.yml:/etc/alertmanager/config.yml:ro" -v "$alerting_secret:/run/secrets/alertmanager_webhook_url:ro" prom/alertmanager:v0.28.1 check-config /etc/alertmanager/config.yml
  docker run --rm --entrypoint=/bin/promtool -v "$PWD/observability/alerts.yml:/etc/prometheus/alerts.yml:ro" prom/prometheus:v3.2.1 check rules /etc/prometheus/alerts.yml
rm -f "$alerting_secret"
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
wait_url "http://127.0.0.1:13133/" "OpenTelemetry Collector"
wait_url "http://127.0.0.1:3200/ready" "Tempo"
wait_url "http://127.0.0.1:3100/ready" "Loki"
wait_url "http://127.0.0.1:9090/-/ready" "Prometheus"
wait_url "http://127.0.0.1:9093/-/ready" "Alertmanager"
wait_url "http://127.0.0.1:3000/api/health" "Grafana"

dashboard_ready=0
for _ in $(seq 1 30); do
  if curl --silent --fail --user "admin:$GF_SECURITY_ADMIN_PASSWORD" "http://127.0.0.1:3000/api/dashboards/uid/eleanor-ridge-observability" >/tmp/er-grafana-dashboard.json; then dashboard_ready=1; break; fi
  sleep 2
done
if [[ "$dashboard_ready" != 1 ]]; then echo "Grafana dashboard was not provisioned." >&2; exit 1; fi
node --input-type=module -e 'import fs from "node:fs";const d=JSON.parse(fs.readFileSync("/tmp/er-grafana-dashboard.json","utf8"));if(d.dashboard?.uid!=="eleanor-ridge-observability"){console.error("Grafana dashboard UID mismatch",d.dashboard?.uid,Object.keys(d));process.exit(1);}'
echo "Grafana dashboard API verified."
tempo_datasource_status="$(curl --silent --show-error --user "admin:$GF_SECURITY_ADMIN_PASSWORD" --output /tmp/er-grafana-tempo-datasource.json --write-out "%{http_code}" "http://127.0.0.1:3000/api/datasources/uid/tempo")"
if [[ "$tempo_datasource_status" != "200" ]]; then "${compose[@]}" logs grafana >&2; echo "Grafana Tempo data source lookup returned HTTP $tempo_datasource_status." >&2; exit 1; fi
node --input-type=module -e 'import fs from "node:fs";const d=JSON.parse(fs.readFileSync("/tmp/er-grafana-tempo-datasource.json","utf8"));if(d.type!=="tempo"||d.uid!=="tempo"){console.error("Grafana Tempo datasource mismatch",d.type,d.uid,Object.keys(d));process.exit(1);}'
echo "Grafana Tempo data source API verified."
loki_datasource_status="$(curl --silent --show-error --user "admin:$GF_SECURITY_ADMIN_PASSWORD" --output /tmp/er-grafana-loki-datasource.json --write-out "%{http_code}" "http://127.0.0.1:3000/api/datasources/uid/loki")"
if [[ "$loki_datasource_status" != "200" ]]; then "${compose[@]}" logs grafana loki >&2; echo "Grafana Loki data source lookup returned HTTP $loki_datasource_status." >&2; exit 1; fi
node --input-type=module -e 'import fs from "node:fs";const d=JSON.parse(fs.readFileSync("/tmp/er-grafana-loki-datasource.json","utf8"));if(d.type!=="loki"||d.uid!=="loki")process.exit(1);'
echo "Grafana Loki data source API verified."

trace_id="0123456789abcdef0123456789abcdef"
node --input-type=module > /tmp/er-otlp-trace-fixture.json <<'NODE'
const end=BigInt(Date.now())*1000000n;const start=end-100000000n;
const span={traceId:"0123456789abcdef0123456789abcdef",spanId:"fedcba9876543210",parentSpanId:"0123456789abcdef",name:"ci-distributed-worker-span",kind:1,startTimeUnixNano:start.toString(),endTimeUnixNano:end.toString(),attributes:[{key:"eleanor.task.outcome",value:{stringValue:"completed"}}],status:{code:1}};
process.stdout.write(JSON.stringify({resourceSpans:[{resource:{attributes:[{key:"service.name",value:{stringValue:"eleanor-ridge-worker"}},{key:"service.instance.id",value:{stringValue:"ci-worker-trace"}}]},scopeSpans:[{scope:{name:"ci.trace"},spans:[span]}]}]}));
NODE
trace_ingest_status="$(curl --silent --show-error --output /tmp/er-otlp-trace-response.txt --write-out "%{http_code}" -H "content-type: application/json" --data-binary @/tmp/er-otlp-trace-fixture.json http://127.0.0.1:4318/v1/traces)"
if [[ "$trace_ingest_status" != "200" && "$trace_ingest_status" != "202" ]]; then "${compose[@]}" logs otel-collector tempo >&2; cat /tmp/er-otlp-trace-response.txt >&2; echo "OTLP trace ingestion returned HTTP $trace_ingest_status." >&2; exit 1; fi
trace_ready=0
for _ in $(seq 1 30); do
  if curl --silent --fail "http://127.0.0.1:3200/api/traces/$trace_id" >/tmp/er-tempo-trace.json 2>/dev/null && grep -q "ci-distributed-worker-span" /tmp/er-tempo-trace.json; then trace_ready=1; break; fi
  sleep 2
done
if [[ "$trace_ready" != 1 ]]; then "${compose[@]}" logs tempo otel-collector >&2; echo "OTLP trace did not round-trip through the collector into Tempo." >&2; exit 1; fi
node --input-type=module -e 'import fs from "node:fs";const t=JSON.parse(fs.readFileSync("/tmp/er-tempo-trace.json","utf8"));if(!JSON.stringify(t).includes("ci-distributed-worker-span"))process.exit(1);'
echo "OTLP-to-Tempo integration passed: worker span is queryable by trace ID; W3C parentage is covered by exporter and worker tests."
node --input-type=module > /tmp/er-otlp-log-fixture.json <<'NODE'
const now=BigInt(Date.now())*1000000n;
process.stdout.write(JSON.stringify({resourceLogs:[{resource:{attributes:[{key:"service.name",value:{stringValue:"eleanor-ridge-worker"}},{key:"service.instance.id",value:{stringValue:"ci-worker-logs"}},{key:"deployment.environment.name",value:{stringValue:"ci"}}]},scopeLogs:[{scope:{name:"ci.logs"},logRecords:[{timeUnixNano:now.toString(),observedTimeUnixNano:now.toString(),severityNumber:17,severityText:"ERROR",body:{stringValue:"ci-centralized-worker-log"},traceId:"0123456789abcdef0123456789abcdef",spanId:"fedcba9876543210",attributes:[{key:"worker_id",value:{stringValue:"ci-worker-1"}},{key:"task_outcome",value:{stringValue:"failed"}}]}]}]}]}));
NODE
log_ingest_status="$(curl --silent --show-error --output /tmp/er-otlp-log-response.txt --write-out "%{http_code}" -H "content-type: application/json" --data-binary @/tmp/er-otlp-log-fixture.json http://127.0.0.1:4318/v1/logs)"
if [[ "$log_ingest_status" != "200" && "$log_ingest_status" != "202" ]]; then "${compose[@]}" logs otel-collector loki >&2; cat /tmp/er-otlp-log-response.txt >&2; echo "OTLP log ingestion returned HTTP $log_ingest_status." >&2; exit 1; fi
log_ready=0
for _ in $(seq 1 30); do
  if curl --silent --fail --get --data-urlencode 'query={service_name="eleanor-ridge-worker"}' --data-urlencode "start=$(date -u -d '5 minutes ago' +%s%N)" --data-urlencode "end=$(date -u +%s%N)" --data-urlencode "limit=50" http://127.0.0.1:3100/loki/api/v1/query_range >/tmp/er-loki-query.json 2>/dev/null && node --input-type=module -e 'import fs from "node:fs";const r=JSON.parse(fs.readFileSync("/tmp/er-loki-query.json","utf8"));process.exit(JSON.stringify(r).includes("ci-centralized-worker-log")?0:1)' 2>/dev/null; then log_ready=1; break; fi
  sleep 2
done
if [[ "$log_ready" != 1 ]]; then "${compose[@]}" logs loki otel-collector >&2; cat /tmp/er-loki-query.json >&2 || true; echo "OTLP logs did not round-trip through the Collector into Loki." >&2; exit 1; fi
echo "OTLP-to-Loki integration passed: worker log is queryable by service label with trace correlation metadata."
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
