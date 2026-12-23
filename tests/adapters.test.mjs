import test from "node:test";
import assert from "node:assert/strict";
import { OpenAICompatibleChat, OpenAICompatibleEmbeddings, SupabaseOrchestrationAdapter, SupabaseQueueAdapter } from "../src/adapters.mjs";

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

test("normalized queue adapter claims and settles work with fencing lease tokens", async () => {
 const calls=[]; const adapter=new SupabaseQueueAdapter({url:"https://example.supabase.co",serviceKey:"service-secret",fetchImpl:async(url,options)=>{calls.push({url,options});return new Response(JSON.stringify([{id:"job-1",status:"running",lease_token:"lease-uuid"}]),{status:200});}});
 const claimed=await adapter.claimTask({workerId:"worker-a",leaseSeconds:45,tenantId:"tenant-a"}); assert.equal(claimed.lease_token,"lease-uuid");
 await adapter.completeTask({taskId:"job-1",workerId:"worker-a",leaseToken:"lease-uuid",result:{ok:true},tenantId:"tenant-a"});
 await adapter.failTask({taskId:"job-1",workerId:"worker-a",leaseToken:"lease-uuid",error:"retry",tenantId:"tenant-a"});
 await adapter.renewTask({taskId:"job-1",workerId:"worker-a",leaseToken:"lease-uuid",leaseSeconds:90,tenantId:"tenant-a"});
 assert.match(calls[0].url,/rpc\/claim_orchestration_task_for_tenant/);
 assert.equal(JSON.parse(calls[0].options.body).p_tenant_id,"tenant-a");
 assert.equal(JSON.parse(calls[1].options.body).p_tenant_id,"tenant-a");
 assert.equal(JSON.parse(calls[1].options.body).p_lease_token,"lease-uuid");
 assert.equal(JSON.parse(calls[2].options.body).p_tenant_id,"tenant-a");
 assert.equal(JSON.parse(calls[2].options.body).p_lease_token,"lease-uuid");
 assert.equal(JSON.parse(calls[3].options.body).p_tenant_id,"tenant-a");
 assert.equal(JSON.parse(calls[3].options.body).p_lease_token,"lease-uuid");
});

test("queue adapter persists and lists audit events within one tenant",async()=>{
 const calls=[];
 const adapter=new SupabaseQueueAdapter({url:"https://example.supabase.co",serviceKey:"service-secret",fetchImpl:async(url,options)=>{calls.push({url,options});return new Response(JSON.stringify([{id:"audit-1"}]),{status:200});}});
 await adapter.recordAudit({tenantId:"tenant-a",action:"scope.denied",method:"POST",path:"/v1/tasks"});
 await adapter.listAuditEvents({tenantId:"tenant-a",limit:25});
 assert.match(calls[0].url,/security_audit_events/);
 assert.equal(JSON.parse(calls[0].options.body).tenant_id,"tenant-a");
 assert.match(calls[1].url,/tenant_id=eq\.tenant-a/);
});

test("queue adapter upserts worker heartbeats and lists only the selected tenant",async()=>{
 const calls=[];
 const adapter=new SupabaseQueueAdapter({url:"https://example.supabase.co",serviceKey:"service-secret",tenantId:"tenant-a",fetchImpl:async(url,options)=>{calls.push({url,options});return new Response(JSON.stringify([{worker_id:"worker-a",tenant_id:"tenant-a",status:"busy"}]),{status:200});}});
 const saved=await adapter.heartbeatWorker({workerId:"worker-a",tenantId:"tenant-a",status:"busy",skills:["memory.search"],currentTaskId:"task-1",lastTaskId:"task-0",lastTaskOutcome:"completed",startedAt:"2026-12-23T00:00:00.000Z"});
 assert.equal(saved.status,"busy");
 assert.match(calls[0].url,/orchestration_worker_heartbeats\?on_conflict=tenant_id,worker_id/);
 const row=JSON.parse(calls[0].options.body);
 assert.equal(row.tenant_id,"tenant-a");
 assert.equal(row.worker_id,"worker-a");
 assert.equal(row.current_task_id,"task-1");
 assert.equal(row.last_task_outcome,"completed");
 assert.equal(row.started_at,"2026-12-23T00:00:00.000Z");
 await adapter.listWorkerHeartbeats({tenantId:"tenant-a",limit:25});
 assert.match(calls[1].url,/tenant_id=eq\.tenant-a/);
 assert.match(calls[1].url,/limit=25/);
});

test("queue failure settlement sends the classified failure type to durable retry RPC", async () => {
 const calls=[];
 const adapter=new SupabaseQueueAdapter({url:"https://example.supabase.co",serviceKey:"service-secret",fetchImpl:async(url,options)=>{calls.push({url,options});return new Response(JSON.stringify([{status:"queued"}]),{status:200});}});
 await adapter.failTask({taskId:"task-retry",workerId:"worker-a",leaseToken:"lease-a",error:"upstream unavailable",failureClass:"circuit_open",tenantId:"tenant-a"});
 assert.match(calls[0].url,/rpc\/fail_orchestration_task_for_tenant/);
 const body=JSON.parse(calls[0].options.body);
 assert.equal(body.p_failure_class,"circuit_open");
 assert.equal(body.p_tenant_id,"tenant-a");
});

test("dead-letter adapter scopes listing and replay to tenant and sends operator attribution",async()=>{
 const calls=[];
 const adapter=new SupabaseQueueAdapter({url:"https://example.supabase.co",serviceKey:"secret",fetchImpl:async(url,options={})=>{calls.push({url,options});return Response.json([{id:71,task_id:"failed-1",status:"queued"}]);}});
 const letters=await adapter.listDeadLetters({tenantId:"tenant-a",limit:25,offset:50,skill:"memory.search",failureClass:"execution"});
 assert.equal(letters[0].id,71);
 assert.match(calls[0].url,/tenant_id=eq\.tenant-a/);
 assert.match(calls[0].url,/skill=eq\.memory.search/);
 assert.match(calls[0].url,/failure_class=eq\.execution/);
 assert.match(calls[0].url,/offset=50/);
 const replay=await adapter.replayDeadLetter({id:"71",requestedBy:"operator-7",tenantId:"tenant-a"});
 assert.equal(replay.status,"queued");
 assert.match(calls[1].url,/rpc\/replay_orchestration_dead_letter_for_tenant/);
 assert.deepEqual(JSON.parse(calls[1].options.body),{p_tenant_id:"tenant-a",p_dead_letter_id:71,p_requested_by:"operator-7"});
});

test("model adapters emit client spans parented to the caller span",async()=>{
 const calls=[],ended=[];const tracer={startSpan:options=>({traceId:options.traceId,spanId:"fedcba9876543210",end:result=>ended.push({options,result})})};
 const fetchImpl=async(url,options)=>{calls.push({url,options});return Response.json(url.endsWith("/embeddings")?{data:[{embedding:[1,0]}]}:{choices:[{message:{content:"ok"}}],model:"test-model",usage:{prompt_tokens:1,completion_tokens:1}});};
 const embedding=new OpenAICompatibleEmbeddings({apiKey:"provider-secret",fetchImpl,tracer});
 const chat=new OpenAICompatibleChat({apiKey:"provider-secret",fetchImpl,tracer});
 await embedding.embed("hello",{traceId:"0123456789abcdef0123456789abcdef",parentSpanId:"0123456789abcdef"});
 await chat.complete({system:"safe",user:"hello",traceId:"0123456789abcdef0123456789abcdef",parentSpanId:"0123456789abcdef"});
 assert.equal(ended.length,2);
 assert.equal(ended[0].options.parentSpanId,"0123456789abcdef");
 assert.equal(ended[0].options.name,"openai.embeddings");
 assert.equal(ended[1].options.name,"openai.chat.completions");
 assert.equal(ended[0].result.statusCode,1);
 assert.match(calls[0].options.headers.traceparent,/^00-0123456789abcdef0123456789abcdef-fedcba9876543210-01$/);
 assert.match(calls[1].options.headers.traceparent,/^00-0123456789abcdef0123456789abcdef-fedcba9876543210-01$/);
});

test("model adapters forward W3C trace context without exposing credentials",async()=>{
 const calls=[];
 const fetchImpl=async(url,options)=>{calls.push({url,options});return Response.json({data:[{embedding:[1,0]}],choices:[{message:{content:"ok"}}],model:"test-model",usage:{total_tokens:2}});};
 const embedding=new OpenAICompatibleEmbeddings({apiKey:"provider-secret",fetchImpl});
 const chat=new OpenAICompatibleChat({apiKey:"provider-secret",fetchImpl});
 await embedding.embed("hello",{traceId:"0123456789abcdef0123456789abcdef"});
 await chat.complete({system:"safe",user:"hello",traceId:"0123456789abcdef0123456789abcdef"});
 assert.match(calls[0].options.headers.traceparent,/^00-0123456789abcdef0123456789abcdef-[0-9a-f]{16}-01$/);
 assert.match(calls[1].options.headers.traceparent,/^00-0123456789abcdef0123456789abcdef-[0-9a-f]{16}-01$/);
 assert.equal(calls[0].options.headers.Authorization,"Bearer provider-secret");
 assert.equal(calls[1].options.headers.Authorization,"Bearer provider-secret");
});
