import test from "node:test";
import assert from "node:assert/strict";
import {AlertDispatcher,Observability,createStructuredLogger,normalizeRoute,traceContext} from "../src/observability.mjs";

test("trace context accepts W3C traceparent and rejects malformed context",()=>{
 const trace=traceContext({traceparent:"00-0123456789abcdef0123456789abcdef-0123456789abcdef-01","x-request-id":"req-123"});
 assert.equal(trace.traceId,"0123456789abcdef0123456789abcdef");
 assert.equal(trace.parentSpanId,"0123456789abcdef");
 assert.equal(trace.requestId,"req-123");
 const fresh=traceContext({traceparent:"bad","x-request-id":"bad request"});
 assert.match(fresh.traceId,/^[0-9a-f]{32}$/);
 assert.match(fresh.spanId,/^[0-9a-f]{16}$/);
 assert.notEqual(fresh.requestId,"bad request");
 const zeroParent=traceContext({traceparent:"00-0123456789abcdef0123456789abcdef-0000000000000000-01"});
 assert.notEqual(zeroParent.traceId,"0123456789abcdef0123456789abcdef");
});

test("route normalization removes high-cardinality identifiers",()=>{
 assert.equal(normalizeRoute("/v1/tasks/12345/renew"),"/v1/tasks/:id/renew");
 assert.equal(normalizeRoute("/v1/ops/dead-letters/123/replay"),"/v1/ops/dead-letters/:id/replay");
 assert.equal(normalizeRoute("/v1/queue/customer-task-identifier/renew"),"/v1/queue/:id/renew");
});

test("observability calculates rolling availability, latency percentiles and error budget",()=>{
 let now=1_700_000_000_000;
 const telemetry=new Observability({now:()=>now,sloTarget:.93,latencyTargetMs:500,windowMs:60000});
 for(let i=0;i<93;i++)telemetry.recordRequest({method:"GET",route:"/v1/tasks/123",status:200,durationMs:100});
 for(let i=0;i<6;i++)telemetry.recordRequest({method:"POST",route:"/v1/tasks/456",status:503,durationMs:1200});
 let slo=telemetry.snapshot();
 assert.equal(slo.sampledRequests,99);
 assert.equal(slo.availabilityRatio,.939394);
 assert.equal(slo.availabilityMet,true);
 assert.equal(slo.p95Ms,1200);
 assert.equal(slo.p99Ms,1200);
 assert.equal(slo.latencyMet,false);
 assert.ok(telemetry.metrics().every(item=>!item.route.includes("123")&&!item.route.includes("456")));
 assert.match(telemetry.prometheus(),/eleanor_http_requests_total 99/);
 now+=60001;
 assert.equal(telemetry.snapshot().sampledRequests,0);
});

test("observability bounds retained samples and route cardinality",()=>{
 const telemetry=new Observability();
 for(let i=0;i<10500;i++)telemetry.recordRequest({route:`/resource/${i}`,status:200});
 assert.equal(telemetry.snapshot().sampledRequests,10000);
 assert.ok(telemetry.metrics().length<=200);
});

test("structured logger emits machine-readable fields without serializing request data",()=>{
 const lines=[];const logger=createStructuredLogger({write:line=>lines.push(JSON.parse(line))});
 logger.warn("slow request",{traceId:"trace-1",durationMs:1200});
 assert.equal(lines[0].level,"warn");
 assert.equal(lines[0].traceId,"trace-1");
 assert.equal(lines[0].durationMs,1200);
 assert.ok(lines[0].timestamp);
 logger.error("provider error",{authorization:"Bearer private-token",error:"Bearer private-token sk-proj-abcdefghijklmnopqrstuvwxyz"});
 assert.equal(lines[1].authorization,"[REDACTED]");
 assert.doesNotMatch(lines[1].error,/private-token|sk-proj/);
});

test("alert dispatcher sends SLO alerts with cooldown and no-op when unconfigured",async()=>{
 let now=1_700_000_000_000,calls=0,payload;
 const dispatcher=new AlertDispatcher({webhookUrl:"https://alerts.example.test/hook",token:"secret-token",now:()=>now,cooldownMs:60000,fetchImpl:async(url,options)=>{calls++;payload=JSON.parse(options.body);assert.equal(options.headers.authorization,"Bearer secret-token");return {ok:true,status:204};},logger:{error(){}}});
 const slo={sampledRequests:25,availabilityMet:false,availabilityRatio:.9,availabilityTarget:.999,latencyMet:false,p95Ms:1500,latencyTargetMs:1000,windowSeconds:900};
 await dispatcher.evaluate(slo);
 assert.equal(calls,2);
 assert.equal(payload.service,"Eleanor Ridge Super Intelligence");
 await dispatcher.evaluate(slo);
 assert.equal(calls,2);
 now+=60001;await dispatcher.evaluate(slo);
 assert.equal(calls,4);
 const disabled=new AlertDispatcher({webhookUrl:"",fetchImpl:async()=>{throw new Error("must not send");}});
 assert.deepEqual(await disabled.sendAlert("test"),{sent:false,reason:"not-configured"});
});

test("alert dispatcher requires HTTPS webhook endpoints",()=>{
 assert.throws(()=>new AlertDispatcher({webhookUrl:"http://example.test/hook"}),/HTTPS/);
});
