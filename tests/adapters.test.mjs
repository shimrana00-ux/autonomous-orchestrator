import test from "node:test";
import assert from "node:assert/strict";
import { SupabaseOrchestrationAdapter } from "../src/adapters.mjs";

test("Supabase orchestration adapter loads and saves the versioned snapshot", async () => {
  const calls = [];
  const snapshot = { version:1, agents:[], tasks:[], events:[] };
  const adapter = new SupabaseOrchestrationAdapter({
    url:"https://example.supabase.co/",
    serviceKey:"test-service-role",
    fetchImpl: async (url, options) => {
      calls.push({ url, options });
      if (options.method === "POST") return new Response(JSON.stringify([{ id:"primary", state:options.body ? JSON.parse(options.body).state : null }]), { status:200 });
      return new Response(JSON.stringify([{ state:snapshot }]), { status:200 });
    }
  });
  assert.deepEqual(await adapter.load(), snapshot);
  const saved = await adapter.save(snapshot);
  assert.equal(saved.id, "primary");
  assert.deepEqual(saved.state, snapshot);
  assert.match(calls[0].url, /orchestration_state\?id=eq\.primary/);
  assert.match(calls[1].url, /orchestration_state\?on_conflict=id/);
  assert.equal(calls[1].options.headers.apikey, "test-service-role");
  assert.match(calls[1].options.headers.Prefer, /resolution=merge-duplicates/);
});

test("Supabase orchestration adapter surfaces storage failures", async () => {
  const adapter = new SupabaseOrchestrationAdapter({
    url:"https://example.supabase.co",
    serviceKey:"test",
    fetchImpl: async () => new Response("database unavailable", { status:503 })
  });
  await assert.rejects(() => adapter.load(), /returned 503/);
});
