#!/usr/bin/env bash
set -euo pipefail
IMAGE="eleanor-ridge-super-intelligence:ci"
NAME="eleanor-ridge-container-ci"
PORT="${CONTAINER_TEST_PORT:-18789}"
TOKEN="container-ci-test-token-at-least-24-chars"
cleanup(){ docker rm -f "$NAME" >/dev/null 2>&1 || true; }
trap cleanup EXIT
docker build --pull -t "$IMAGE" .
docker run -d --name "$NAME" -p "127.0.0.1:$PORT:8787" -e NODE_ENV=production -e SUPER_INTELLIGENCE_API_KEY="$TOKEN" "$IMAGE" >/dev/null
container_uid="$(docker exec "$NAME" id -u)"
if [[ "$container_uid" == "0" ]]; then echo "Container must not run as root." >&2; exit 1; fi
ready=0
for _ in $(seq 1 40); do
  if curl --silent --fail "http://127.0.0.1:$PORT/health" >/tmp/er-container-health.json; then ready=1; break; fi
  sleep 1
done
if [[ "$ready" != 1 ]]; then docker logs "$NAME" >&2; echo "Container did not become healthy." >&2; exit 1; fi
curl --silent --fail "http://127.0.0.1:$PORT/ops" >/tmp/er-container-ops.html
if ! grep -q "Operations Center" /tmp/er-container-ops.html; then echo "Operations dashboard asset was not served by the container." >&2; exit 1; fi
node --input-type=module -e 'import fs from "node:fs";const h=JSON.parse(fs.readFileSync("/tmp/er-container-health.json","utf8"));if(h.ok!==true||h.storage!=="ephemeral-memory")process.exit(1);'
curl --silent --fail -H "Authorization: Bearer $TOKEN" "http://127.0.0.1:$PORT/v1/metrics" >/tmp/er-container-metrics.json
node --input-type=module -e 'import fs from "node:fs";const m=JSON.parse(fs.readFileSync("/tmp/er-container-metrics.json","utf8"));if(m.service!=="Eleanor Ridge Super Intelligence"||typeof m.tasks?.total!=="number")process.exit(1);'
printf 'Container integration passed: non-root image startup, health endpoint, operations dashboard, and authenticated metrics.\n'
