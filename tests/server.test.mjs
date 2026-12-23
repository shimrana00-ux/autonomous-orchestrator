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
  const unauthorized = await fetch(base + "/v1/skills");
  assert.equal(unauthorized.status, 401);
  const headers = { Authorization: `Bearer ${key}`, "Content-Type": "application/json" };
  const metrics = await fetch(base + "/v1/metrics", { headers });
  assert.equal(metrics.status, 200);
  const initialMetrics = await metrics.json();
  assert.equal(initialMetrics.tasks.total, 0);
  assert.equal(initialMetrics.storage, "ephemeral-memory");
  const agent = await fetch(base + "/v1/agents", { method:"POST", headers, body:JSON.stringify({ id:"memory-agent", role:"Memory worker", skills:["memory.write"] }) });
  assert.equal(agent.status, 201);
  const queued = await fetch(base + "/v1/tasks", { method:"POST", headers, body:JSON.stringify({ id:"write-1", skill:"memory.write", input:{ brand:"Eleanor Ridge", title:"Semantic memory", summary:"Persistent topic recall", embedding:[1,0], status:"draft" } }) });
  assert.equal(queued.status, 202);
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
