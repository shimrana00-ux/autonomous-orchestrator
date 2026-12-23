import test from "node:test";
import assert from "node:assert/strict";
import { cosineSimilarity, similarityDecision, InMemoryMemoryStore, SkillRegistry, AgentOrchestrator } from "../src/core.mjs";

test("cosine similarity handles identical and orthogonal vectors", () => {
  assert.equal(cosineSimilarity([1,0], [1,0]), 1);
  assert.equal(cosineSimilarity([1,0], [0,1]), 0);
});
test("similarity thresholds classify reject, review, keep", () => {
  assert.equal(similarityDecision(.9), "reject");
  assert.equal(similarityDecision(.84), "review");
  assert.equal(similarityDecision(.4), "keep");
});
test("memory search isolates brands and ranks by semantic similarity", async () => {
  const store = new InMemoryMemoryStore();
  await store.upsert({ brand:"Eleanor Ridge", title:"Agent memory", status:"published", publishedAt:new Date().toISOString(), embedding:[1,0] });
  await store.upsert({ brand:"The Wealth Playbook", title:"Portfolio allocation", status:"published", publishedAt:new Date().toISOString(), embedding:[1,0] });
  const found = await store.search({ brand:"Eleanor Ridge", embedding:[1,0] });
  assert.equal(found.length, 1);
  assert.equal(found[0].similarity, 1);
});
test("orchestrator respects dependencies and agent skill capabilities", async () => {
  const registry = new SkillRegistry();
  registry.register("research", { handler: async ({ topic }) => ({ source:topic }) });
  registry.register("write", { handler: async ({ source }) => ({ script:`about ${source}` }) });
  const engine = new AgentOrchestrator({ registry, maxConcurrency:2 });
  engine.registerAgent({ id:"researcher", role:"Research", skills:["research"] });
  engine.registerAgent({ id:"writer", role:"Writer", skills:["write"] });
  engine.enqueue({ id:"a", skill:"research", input:{ topic:"vector memory" } });
  engine.enqueue({ id:"b", skill:"write", input:{ source:"vector memory" }, dependsOn:["a"] });
  const result = await engine.run();
  assert.deepEqual(result.tasks.map(t=>t.status), ["completed","completed"]);
});
test("failed prerequisites block downstream work without hanging", async () => {
  const registry = new SkillRegistry();
  registry.register("fail", { handler: async () => { throw new Error("expected"); } });
  registry.register("next", { handler: async () => "should not run" });
  const engine = new AgentOrchestrator({ registry, maxAttempts:1 });
  engine.registerAgent({ id:"a", role:"worker", skills:["fail","next"] });
  engine.enqueue({ id:"a1", skill:"fail" });
  engine.enqueue({ id:"b1", skill:"next", dependsOn:["a1"] });
  const result = await engine.run();
  assert.equal(result.tasks.find(t=>t.id==="a1").status, "failed");
  assert.equal(result.tasks.find(t=>t.id==="b1").status, "blocked");
});
test("tasks without a capable agent are blocked instead of looping forever", async () => {
  const registry = new SkillRegistry();
  registry.register("special", { handler: async () => true });
  const engine = new AgentOrchestrator({ registry });
  engine.registerAgent({ id:"general", role:"General", skills:["other"] });
  engine.enqueue({ id:"orphan", skill:"special" });
  const result = await engine.run();
  assert.equal(result.tasks[0].status, "blocked");
});

test("retryable task failures retry once and then complete", async () => {
  const registry = new SkillRegistry();
  let calls = 0;
  registry.register("flaky", { handler: async () => {
    calls++;
    if (calls === 1) throw new Error("temporary");
    return "recovered";
  }});
  const engine = new AgentOrchestrator({ registry, maxAttempts: 2 });
  engine.registerAgent({ id:"resilient", role:"Retry worker", skills:["flaky"] });
  engine.enqueue({ id:"retry", skill:"flaky" });
  const result = await engine.run();
  assert.equal(calls, 2);
  assert.equal(result.tasks[0].status, "completed");
  assert.equal(result.tasks[0].attempts, 2);
});

test("memory normalization rejects invalid status, empty vectors, and unsafe source URLs", async () => {
  const store = new InMemoryMemoryStore();
  await assert.rejects(() => store.upsert({ brand:"Eleanor Ridge", title:"Bad status", status:"live", embedding:[1] }), /Memory status/);
  await assert.rejects(() => store.upsert({ brand:"Eleanor Ridge", title:"Empty vector", embedding:[] }), /non-empty array/);
  await assert.rejects(() => store.upsert({ brand:"Eleanor Ridge", title:"Unsafe source", embedding:[1], sourceUrls:["javascript:alert(1)"] }), /HTTP\(S\) URLs/);
  await assert.rejects(() => store.upsert({ brand:"Eleanor Ridge", title:"Invalid date", embedding:[1], publishedAt:"not-a-date" }), /valid date/);
});

test("orchestration state restores agents, completed work, events, and requeues interrupted work", async () => {
  const registry = new SkillRegistry();
  registry.register("work", { handler: async ({ value }) => value });
  const source = new AgentOrchestrator({ registry, maxAttempts: 2 });
  source.registerAgent({ id:"worker", role:"Worker", skills:["work"] });
  source.enqueue({ id:"done", skill:"work", input:{ value:7 } });
  await source.run();
  const snapshot = source.exportState();
  snapshot.tasks.push({ id:"interrupted", skill:"work", input:{ value:9 }, dependsOn:[], priority:0, status:"running", attempts:1, result:null, error:null, createdAt:new Date().toISOString() });
  const restored = new AgentOrchestrator({ registry, maxAttempts: 2 });
  restored.restoreState(snapshot);
  assert.equal(restored.agents()[0].active, false);
  assert.equal(restored.tasks().find(task => task.id === "done").status, "completed");
  assert.equal(restored.tasks().find(task => task.id === "interrupted").status, "queued");
  assert.ok(restored.events().some(event => event.type === "orchestration.restored"));
  const rerun = await restored.run();
  assert.equal(rerun.tasks.find(task => task.id === "interrupted").status, "completed");
});
test("orchestration state rejects unregistered capabilities", () => {
  const registry = new SkillRegistry();
  registry.register("safe", { handler: async () => true });
  const engine = new AgentOrchestrator({ registry });
  assert.throws(() => engine.restoreState({ version:1, agents:[{id:"x",role:"x",skills:["unknown"]}], tasks:[], events:[] }), /Invalid agent/);
});

test("orchestrator persists state transitions while tasks execute", async () => {
  const registry = new SkillRegistry();
  const observed = [];
  registry.register("work", { handler: async () => "done" });
  const engine = new AgentOrchestrator({ registry, onStateChange: async state => { observed.push(state.tasks[0]?.status); } });
  engine.registerAgent({ id:"worker", role:"Worker", skills:["work"] });
  engine.enqueue({ id:"durable", skill:"work" });
  await engine.run();
  assert.ok(observed.includes("running"));
  assert.ok(observed.includes("completed"));
});
