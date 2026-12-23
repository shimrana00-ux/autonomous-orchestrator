import test from "node:test";
import assert from "node:assert/strict";
import { WorkerRuntime } from "../src/worker.mjs";

function registry(handler) {
  return { list: () => [{ name: "test.echo" }], get: name => name === "test.echo" ? { handler } : null };
}

test("worker registers its capabilities and completes a claimed task", async () => {
  const calls = [];
  const queue = {
    registerAgent: async input => calls.push(["register", input]),
    claimTask: async () => ({ id: "task-1", skill: "test.echo", input: { value: 7 }, lease_token: "lease-1" }),
    completeTask: async input => { calls.push(["complete", input]); return { id: "task-1", status: "completed" }; },
    failTask: async input => { calls.push(["fail", input]); return input; },
    renewTask: async () => ({ id: "task-1" })
  };
  const worker = new WorkerRuntime({ queue, registry: registry(async input => ({ echoed: input.value })), workerId: "worker-test", tenantId:"tenant-worker" });
  await worker.register();
  const result = await worker.runOnce();
  assert.equal(result.claimed,true);
  assert.equal(result.settled,true);
  assert.equal(result.taskId,"task-1");
  assert.equal(result.outcome,"completed");
  assert.match(result.traceId,/^[0-9a-f]{32}$/);
  assert.equal(calls[0][1].id, "worker-test");
  assert.equal(calls[0][1].tenantId,"tenant-worker");
  assert.deepEqual(calls[0][1].skills, ["test.echo"]);
  assert.deepEqual(calls[1][1].result, { echoed: 7 });
  assert.equal(calls[1][1].leaseToken, "lease-1");
});

test("worker records skill failures through the lease-protected failure endpoint", async () => {
  let failure;
  const queue = {
    claimTask: async () => ({ id: "task-2", skill: "test.echo", input: {}, lease_token: "lease-2" }),
    failTask: async input => { failure = input; return { status: "queued" }; },
    completeTask: async () => assert.fail("failed skill must not complete"),
    renewTask: async () => ({ id: "task-2" })
  };
  const worker = new WorkerRuntime({ queue, registry: registry(async () => { throw new Error("controlled failure"); }), workerId: "worker-test" });
  const result = await worker.runOnce();
  assert.equal(result.outcome, "failed");
  assert.equal(failure.error, "controlled failure");
  assert.equal(failure.leaseToken, "lease-2");
});

test("worker does not settle a task when its lease renewal is lost", async () => {
  let completeCalls = 0;
  let release;
  const gate = new Promise(resolve => { release = resolve; });
  const queue = {
    claimTask: async () => ({ id: "task-3", skill: "test.echo", input: {}, lease_token: "lease-3" }),
    renewTask: async () => null,
    completeTask: async () => { completeCalls++; return {}; },
    failTask: async () => ({})
  };
  const worker = new WorkerRuntime({ queue, registry: registry(async () => { await gate; return { ok: true }; }), workerId: "worker-test", leaseSeconds: 15 });
  const running = worker.runOnce();
  await new Promise(resolve => setTimeout(resolve, 5100));
  release();
  const result = await running;
  assert.equal(result.outcome, "lease-lost");
  assert.equal(completeCalls, 0);
});

test("worker marks an unavailable skill as failed instead of executing arbitrary code", async () => {
  let failure;
  const queue = {
    claimTask: async () => ({ id: "task-4", skill: "unregistered.skill", input: {}, lease_token: "lease-4" }),
    failTask: async input => { failure = input; return {}; }
  };
  const worker = new WorkerRuntime({ queue, registry: registry(async () => "never"), workerId: "worker-test" });
  const result = await worker.runOnce();
  assert.equal(result.outcome, "unsupported-skill");
  assert.match(failure.error, /does not have registered skill/);
});

test("worker publishes busy and online heartbeats with the latest task outcome",async()=>{
 const beats=[];
 const queue={
  registerAgent:async input=>input,
  claimTask:async()=>({id:"task-heartbeat",skill:"test.echo",input:{},lease_token:"lease-hb"}),
  heartbeatWorker:async input=>{beats.push(input);return input;},
  completeTask:async()=>({status:"completed"}),
  renewTask:async()=>({id:"task-heartbeat"})
 };
 const worker=new WorkerRuntime({queue,registry:registry(async()=>({ok:true})),workerId:"worker-heartbeat",tenantId:"tenant-hb"});
 await worker.register();
 const result=await worker.runOnce();
 assert.equal(result.outcome,"completed");
 assert.deepEqual(beats.map(beat=>beat.status),["online","busy","online"]);
 assert.equal(beats[1].currentTaskId,"task-heartbeat");
 assert.equal(beats[2].currentTaskId,null);
 assert.equal(beats[2].lastTaskId,"task-heartbeat");
 assert.equal(beats[2].lastTaskOutcome,"completed");
 assert.equal(beats[2].tenantId,"tenant-hb");
});

test("worker opens a skill circuit after repeated failures and safely defers later work", async () => {
  let handlerCalls = 0;
  let taskNumber = 0;
  const failures = [];
  const queue = {
    claimTask: async () => ({ id: `breaker-task-${++taskNumber}`, skill: "test.echo", input: {}, lease_token: `lease-${taskNumber}` }),
    failTask: async input => { failures.push(input); return { status: "queued" }; },
    completeTask: async () => assert.fail("failing skill must not complete")
  };
  const worker = new WorkerRuntime({
    queue, registry: registry(async () => { handlerCalls++; throw new Error("provider unavailable"); }),
    workerId: "worker-breaker", circuitFailureThreshold: 1, circuitResetTimeoutMs: 60000,
    logger: { error() {}, warn() {} }
  });
  const first = await worker.runOnce();
  const second = await worker.runOnce();
  assert.equal(first.outcome, "failed");
  assert.equal(second.outcome, "circuit-open");
  assert.equal(handlerCalls, 1);
  assert.equal(failures.length, 2);
  assert.equal(failures[0].failureClass, "execution");
  assert.equal(failures[1].failureClass, "circuit_open");
  assert.equal(worker.circuitFor("test.echo").snapshot().state, "open");
});

test("worker defers provider execution when the shared breaker denies a fleet-wide permit", async () => {
  let handlerCalls=0, failure;
  const queue={
    claimTask:async()=>({id:"shared-breaker-task",skill:"test.echo",input:{},lease_token:"shared-lease"}),
    acquireCircuitPermit:async()=>({allowed:false,state:"open",retry_at:new Date(Date.now()+30000).toISOString()}),
    failTask:async input=>{failure=input;return {status:"queued"};}
  };
  const worker=new WorkerRuntime({queue,registry:registry(async()=>{handlerCalls++;return "unsafe";}),workerId:"worker-shared-breaker",logger:{error(){},warn(){}}});
  const result=await worker.runOnce();
  assert.equal(result.outcome,"circuit-open");
  assert.equal(handlerCalls,0);
  assert.equal(failure.failureClass,"circuit_open");
});

test("worker fails closed when distributed circuit coordination is unavailable", async () => {
  let handlerCalls=0, failure;
  const queue={
    claimTask:async()=>({id:"coordination-down-task",skill:"test.echo",input:{},lease_token:"coordination-lease"}),
    acquireCircuitPermit:async()=>{throw new Error("database unavailable");},
    failTask:async input=>{failure=input;return {status:"queued"};}
  };
  const worker=new WorkerRuntime({queue,registry:registry(async()=>{handlerCalls++;return "unsafe";}),workerId:"worker-coordination-down",logger:{error(){},warn(){}}});
  const result=await worker.runOnce();
  assert.equal(result.outcome,"circuit-coordination-unavailable");
  assert.equal(handlerCalls,0);
  assert.equal(failure.failureClass,"circuit_open");
});

test("worker reports provider failures and successful recovery to shared breaker storage", async () => {
  const events=[];
  const queue={
    claimTask:async()=>({id:"distributed-task",skill:"test.echo",input:{},lease_token:"distributed-lease"}),
    acquireCircuitPermit:async()=>({allowed:true,state:"half-open",probe_token:"probe-token"}),
    recordCircuitFailure:async input=>{events.push(["failure",input]);},
    recordCircuitSuccess:async input=>{events.push(["success",input]);},
    failTask:async()=>({status:"queued"}),
    completeTask:async()=>({status:"completed"})
  };
  const failing=new WorkerRuntime({queue,registry:registry(async()=>{throw new Error("provider outage");}),workerId:"worker-probe-fail",logger:{error(){},warn(){}}});
  await failing.runOnce();
  assert.equal(events[0][0],"failure");
  assert.equal(events[0][1].probeToken,"probe-token");
  const succeeding=new WorkerRuntime({queue,registry:registry(async()=>({ok:true})),workerId:"worker-probe-success",logger:{error(){},warn(){}}});
  await succeeding.runOnce();
  assert.equal(events[1][0],"success");
  assert.equal(events[1][1].probeToken,"probe-token");
});

test("worker defers a circuit-blocked claim without consuming an execution attempt", async () => {
  let deferred, failCalls=0;
  const queue={
    claimTask:async()=>({id:"defer-task",skill:"test.echo",input:{},lease_token:"defer-lease"}),
    acquireCircuitPermit:async()=>({allowed:false,state:"open",retry_at:new Date(Date.now()+12000).toISOString()}),
    deferTaskForCircuit:async input=>{deferred=input;return {status:"queued"};},
    failTask:async()=>{failCalls++;return {};}
  };
  const worker=new WorkerRuntime({queue,registry:registry(async()=>assert.fail("handler must not execute")),workerId:"worker-defer",logger:{error(){},warn(){}}});
  const result=await worker.runOnce();
  assert.equal(result.outcome,"circuit-open");
  assert.equal(failCalls,0);
  assert.equal(deferred.taskId,"defer-task");
  assert.ok(deferred.retryAfterSeconds>=1&&deferred.retryAfterSeconds<=13);
});

test("multiple skills can share one provider-level circuit identity", async () => {
  let circuitKey;
  const queue={
    claimTask:async()=>({id:"provider-key-task",skill:"memory.search",input:{},lease_token:"provider-lease"}),
    acquireCircuitPermit:async input=>{circuitKey=input.skill;return {allowed:false,state:"open",retry_at:new Date(Date.now()+5000).toISOString()};},
    deferTaskForCircuit:async()=>({status:"queued"})
  };
  const providerRegistry={
    list:()=>[{name:"memory.search",providerKey:"openai"},{name:"reasoning.synthesize",providerKey:"openai"}],
    get:()=>({providerKey:"openai",handler:async()=>assert.fail("shared provider is open")})
  };
  const worker=new WorkerRuntime({queue,registry:providerRegistry,workerId:"worker-provider-key",logger:{error(){},warn(){}}});
  await worker.runOnce();
  assert.equal(circuitKey,"openai");
});

test("worker preserves durable trace context for skill handlers and outcomes",async()=>{
 let handlerContext;
 const queue={
  claimTask:async()=>({id:"trace-worker-task",skill:"test.echo",input:{},lease_token:"trace-lease",trace_id:"abcdef0123456789abcdef0123456789",trace_parent_span_id:"1234567890abcdef"}),
  completeTask:async()=>({status:"completed"})
 };
 const spans=[];const tracer={startSpan:options=>{const span={spanId:"fedcba0987654321",options,end:result=>spans.push({options,result})};spans.push({started:options});return span;}};\n const worker=new WorkerRuntime({queue,registry:registry(async(input,context)=>{handlerContext=context;return {ok:true};}),workerId:"worker-trace",tracer,logger:{info(){},warn(){},error(){}}});
 const result=await worker.runOnce();
 assert.equal(handlerContext.traceId,"abcdef0123456789abcdef0123456789");\n assert.equal(handlerContext.parentSpanId,"fedcba0987654321");\n assert.equal(spans[0].options.parentSpanId,"1234567890abcdef");\n assert.equal(spans[1].result.statusCode,1);
 assert.equal(handlerContext.taskId,"trace-worker-task");
 assert.equal(result.traceId,handlerContext.traceId);
});


test("worker runtime records claims, outcomes, heartbeat health, and lease failures",async()=>{
 const {WorkerFleetObservability}=await import("../src/observability.mjs");const telemetry=new WorkerFleetObservability();const queue={registerAgent:async x=>x,heartbeatWorker:async x=>x,claimTask:async()=>({id:"telemetry-task",skill:"test.echo",input:{},lease_token:"telemetry-lease",created_at:new Date(Date.now()-125).toISOString()}),completeTask:async()=>({status:"completed"}),renewTask:async()=>({id:"telemetry-task"})};
 const worker=new WorkerRuntime({queue,registry:registry(async()=>({ok:true})),workerId:"worker-telemetry",telemetry});await worker.register();await worker.runOnce();const snapshot=telemetry.snapshot();assert.equal(snapshot.totals.claimed,1);assert.equal(snapshot.totals.completed,1);assert.equal(snapshot.inFlight,0);assert.equal(snapshot.totals.heartbeatSuccess,3);assert.equal(snapshot.queueWait.count,1);assert.equal(snapshot.execution.count,1);
});
