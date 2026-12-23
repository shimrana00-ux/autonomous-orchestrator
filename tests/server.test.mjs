import test from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";

test("HTTP API authenticates agents and executes a registered memory skill", async t => {
  const port = 18787;
  const key = "local-test-secret";
  const child = spawn(process.execPath, ["src/server.mjs"], {
    env: { ...process.env, PORT: String(port), NODE_ENV: "production", SUPER_INTELLIGENCE_API_KEY: key, OPENAI_API_KEY: "" , SUPABASE_URL: "", SUPABASE_SERVICE_ROLE_KEY: "" },
    stdio: "ignore"
  });
  t.after(() => child.kill("SIGTERM"));
  const base = `http://127.0.0.1:${port}`;
  let ready = false;
  for (let i = 0; i < 50; i++) {
    try { if ((await fetch(base + "/health")).ok) { ready = true; break; } } catch {}
    await new Promise(resolve => setTimeout(resolve, 100));
  }
  assert.equal(ready, true, "server should start");
  const health = await fetch(base + "/health");
  const healthBody = await health.json();
  assert.equal(healthBody.telemetry.enabled,false);
  const dashboard = await fetch(base + "/ops");
  assert.equal(dashboard.status, 200);
  assert.match(dashboard.headers.get("content-type"), /text\/html/);
  assert.equal(dashboard.headers.get("x-frame-options"), "DENY");
  assert.match(await dashboard.text(), /Operations Center/);
  const unauthorized = await fetch(base + "/v1/skills");
  assert.equal(unauthorized.status, 401);
  const headers = { Authorization: `Bearer ${key}`, "Content-Type": "application/json" };
  const metrics = await fetch(base + "/v1/metrics", { headers });
  assert.equal(metrics.status, 200);
  const initialMetrics = await metrics.json();
  assert.equal(initialMetrics.tasks.total, 0);
  assert.equal(initialMetrics.storage, "ephemeral-memory");
  assert.equal(initialMetrics.externalTelemetry.enabled,false);
  const prometheus = await fetch(base + "/v1/metrics/prometheus", { headers });
  assert.equal(prometheus.status,200);
  assert.match(prometheus.headers.get("content-type"),/text\/plain/);
  assert.match(await prometheus.text(),/eleanor_http_requests_total/);
  const agent = await fetch(base + "/v1/agents", { method:"POST", headers, body:JSON.stringify({ id:"memory-agent", role:"Memory worker", skills:["memory.write"] }) });
  assert.equal(agent.status, 201);
  const queued = await fetch(base + "/v1/tasks", { method:"POST", headers:{...headers,traceparent:"00-0123456789abcdef0123456789abcdef-0123456789abcdef-01"}, body:JSON.stringify({ id:"write-1", skill:"memory.write", input:{ brand:"Eleanor Ridge", title:"Semantic memory", summary:"Persistent topic recall", embedding:[1,0], status:"draft" } }) });
  assert.equal(queued.status, 202);
  const queuedBody=await queued.json();
  const responseTraceparent=queued.headers.get("traceparent").split("-");
  assert.equal(responseTraceparent[1],"0123456789abcdef0123456789abcdef");
  assert.equal(queuedBody.task.traceId,"0123456789abcdef0123456789abcdef");
  assert.equal(queuedBody.task.traceParentSpanId,responseTraceparent[2]);
  const run = await fetch(base + "/v1/tasks/run", { method:"POST", headers });
  assert.equal(run.status, 200);
  const result = await run.json();
  assert.equal(result.tasks[0].status, "completed");
  const afterMetrics = await fetch(base + "/v1/metrics", { headers });
  const metricsBody = await afterMetrics.json();
  assert.equal(metricsBody.tasks.byStatus.completed, 1);
  assert.equal(metricsBody.agents.total, 1);
  assert.equal(metricsBody.activeRun, false);
  const invalid = await fetch(base + "/v1/memories", { method:"POST", headers, body:JSON.stringify({ brand:"Eleanor Ridge", title:"Unconfirmed video", embedding:[1,0], status:"published" }) });
  assert.equal(invalid.status, 400);
  const badTask = await fetch(base + "/v1/tasks", { method:"POST", headers, body:JSON.stringify({ skill:"memory.write", input:[] }) });
  assert.equal(badTask.status, 400);
  const oversized = await fetch(base + "/v1/tasks", { method:"POST", headers, body:JSON.stringify({ skill:"memory.write", input:{ payload:"x".repeat(270000) } }) });
  assert.equal(oversized.status, 413);
});

test("tenant API credentials enforce route scopes and expose tenant-only audit events", async t => {
  const port=18788;
  const token="tenant-read-token-which-is-at-least-24-chars";
  const child=spawn(process.execPath,["src/server.mjs"],{
    env:{...process.env,PORT:String(port),NODE_ENV:"production",SUPER_INTELLIGENCE_API_KEY:"",TENANT_API_KEYS:JSON.stringify([{token,tenantId:"tenant-alpha",scopes:["tasks:read","audit:read"]}]),SUPABASE_URL:"",SUPABASE_SERVICE_ROLE_KEY:"",OPENAI_API_KEY:""},
    stdio:"ignore"
  });
  t.after(()=>child.kill("SIGTERM"));
  const base=`http://127.0.0.1:${port}`;
  let ready=false;
  for(let i=0;i<50;i++){try{if((await fetch(base+"/health")).ok){ready=true;break;}}catch{} await new Promise(resolve=>setTimeout(resolve,100));}
  assert.equal(ready,true);
  const headers={Authorization:`Bearer ${token}`,"Content-Type":"application/json"};
  const read=await fetch(base+"/v1/tasks",{headers});
  assert.equal(read.status,200);
  assert.equal(read.headers.get("x-content-type-options"),"nosniff");
  assert.ok(read.headers.get("x-ratelimit-limit"));
  const write=await fetch(base+"/v1/tasks",{method:"POST",headers,body:JSON.stringify({skill:"memory.write"})});
  assert.equal(write.status,403);
  const audit=await fetch(base+"/v1/security/audit",{headers});
  assert.equal(audit.status,200);
  const events=await audit.json();
  assert.ok(events.events.some(event=>event.action==="scope.denied"));
  assert.ok(events.events.every(event=>event.tenantId==="tenant-alpha"));
});

test("worker operations endpoint enforces workers:read and requires durable storage",async t=>{
 const port=18789;
 const reader="worker-ops-read-token-at-least-24-characters";
 const limited="worker-ops-limited-token-at-least-24-chars";
 const metricsReader="queue-metrics-read-token-at-least-24-chars";
 const child=spawn(process.execPath,["src/server.mjs"],{env:{...process.env,PORT:String(port),NODE_ENV:"production",SUPER_INTELLIGENCE_API_KEY:"",TENANT_API_KEYS:JSON.stringify([{token:reader,tenantId:"tenant-ops",scopes:["workers:read"]},{token:limited,tenantId:"tenant-ops",scopes:["tasks:read"]},{token:metricsReader,tenantId:"tenant-ops",scopes:["metrics:read"]}]),SUPABASE_URL:"",SUPABASE_SERVICE_ROLE_KEY:"",OPENAI_API_KEY:""},stdio:"ignore"});
 t.after(()=>child.kill("SIGTERM"));
 const base=`http://127.0.0.1:${port}`;
 let ready=false;
 for(let i=0;i<50;i++){try{if((await fetch(base+"/health")).ok){ready=true;break;}}catch{} await new Promise(resolve=>setTimeout(resolve,100));}
 assert.equal(ready,true);
 const forbidden=await fetch(base+"/v1/ops/workers",{headers:{Authorization:`Bearer ${limited}`}});
 assert.equal(forbidden.status,403);
 const unavailable=await fetch(base+"/v1/ops/workers",{headers:{Authorization:`Bearer ${reader}`}});
 assert.equal(unavailable.status,503);
 const queueUnavailable=await fetch(base+"/v1/ops/queue",{headers:{Authorization:`Bearer ${metricsReader}`}});
 assert.equal(queueUnavailable.status,503);
});

test("API exposes scoped Prometheus metrics and propagates W3C trace context",async t=>{
 const port=18790,token="observability-metrics-token-at-least-24chars",limited="observability-limited-token-at-least-24chars";
 const child=spawn(process.execPath,["src/server.mjs"],{env:{...process.env,PORT:String(port),NODE_ENV:"production",SUPER_INTELLIGENCE_API_KEY:"",TENANT_API_KEYS:JSON.stringify([{token,tenantId:"tenant-observe",scopes:["metrics:read","tasks:read","tasks:write"]},{token:limited,tenantId:"tenant-observe",scopes:["tasks:read"]}]),SUPABASE_URL:"",SUPABASE_SERVICE_ROLE_KEY:"",OPENAI_API_KEY:"",ALERT_WEBHOOK_URL:""},stdio:"ignore"});
 t.after(()=>child.kill("SIGTERM"));
 const base=`http://127.0.0.1:${port}`;let ready=false;
 for(let i=0;i<50;i++){try{if((await fetch(base+"/health")).ok){ready=true;break;}}catch{}await new Promise(resolve=>setTimeout(resolve,100));}
 assert.equal(ready,true);
 const traceparent="00-0123456789abcdef0123456789abcdef-0123456789abcdef-01";
 const task=await fetch(base+"/v1/tasks",{method:"POST",headers:{Authorization:`Bearer ${token}`,"Content-Type":"application/json",traceparent},body:JSON.stringify({id:"trace-api-task",skill:"memory.write",input:{brand:"Eleanor Ridge",title:"Trace test",embedding:[1]}})});
 assert.equal(task.status,202);
 assert.equal(task.headers.get("x-trace-id"),"0123456789abcdef0123456789abcdef");
 assert.ok(task.headers.get("x-request-id"));
 const body=await task.json();assert.equal(body.task.traceId,"0123456789abcdef0123456789abcdef");
 const denied=await fetch(base+"/v1/metrics/prometheus",{headers:{Authorization:`Bearer ${limited}`}});
 assert.equal(denied.status,403);
 const metrics=await fetch(base+"/v1/metrics/prometheus",{headers:{Authorization:`Bearer ${token}`}});
 assert.equal(metrics.status,200);
 assert.match(metrics.headers.get("content-type"),/text\/plain/);
 assert.match(await metrics.text(),/eleanor_http_requests_total/);
 const json=await fetch(base+"/v1/metrics",{headers:{Authorization:`Bearer ${token}`}});
 const metricsBody=await json.json();
 assert.ok(metricsBody.slo.sampledRequests>=4);
 assert.ok(metricsBody.http.totals.requests>=4);
 assert.equal(typeof metricsBody.slo.availabilityMet,"boolean");
});
