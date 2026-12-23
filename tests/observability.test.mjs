import test from "node:test";
import assert from "node:assert/strict";
import {AlertDispatcher,Observability,OtlpLogsExporter,OtlpMetricsExporter,OtlpTraceExporter,createStructuredLogger,normalizeRoute,traceContext} from "../src/observability.mjs";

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


test("OTLP exporter emits per-instance cumulative counters, histograms, SLO gauges, and auth headers",async()=>{
 let now=1_700_000_000_000,request;
 const telemetry=new Observability({now:()=>now,sloTarget:.99,latencyTargetMs:100,windowMs:60000});
 telemetry.recordRequest({method:"GET",route:"/v1/tasks/123",status:200,durationMs:40});
 telemetry.recordRequest({method:"GET",route:"/v1/tasks/456",status:503,durationMs:75});
 const exporter=new OtlpMetricsExporter({
  endpoint:"https://collector.example.test/otlp/",
  headers:"x-collector-key=collector-secret,authorization=Bearer collector-token",
  instanceId:"api-instance-test",
  now:()=>now,
  fetchImpl:async(url,options)=>{request={url,options};return new Response(null,{status:200});}
 });
 assert.equal((await exporter.flush(telemetry)).sent,true);
 assert.equal(request.url,"https://collector.example.test/otlp/v1/metrics");
 assert.equal(request.options.headers["x-collector-key"],"collector-secret");
 const payload=JSON.parse(request.options.body);
 const resource=payload.resourceMetrics[0];
 assert.equal(resource.resource.attributes.find(a=>a.key==="service.instance.id").value.stringValue,"api-instance-test");
 const metrics=resource.scopeMetrics[0].metrics;
 const requests=metrics.find(m=>m.name==="eleanor_http_requests");
 assert.equal(requests.sum.aggregationTemporality,2);
 assert.equal(requests.sum.dataPoints.find(point=>point.attributes.some(a=>a.key==="scope"&&a.value.stringValue==="all")).asInt,"2");
 const histogram=metrics.find(m=>m.name==="eleanor_http_request_duration_ms").histogram.dataPoints.find(point=>point.attributes.some(a=>a.key==="scope"&&a.value.stringValue==="all"));
 assert.equal(histogram.count,"2");
 assert.deepEqual(histogram.bucketCounts,["1","1","0","0","0","0","0","0","0"]);
 assert.equal(metrics.find(m=>m.name==="eleanor_slo_sampled_requests").gauge.dataPoints[0].asDouble,2);
 assert.equal(exporter.status.lastError,null);
 assert.ok(exporter.status.lastSuccessAt);
});

test("OTLP exporter is disabled by default and records collector failures without crashing",async()=>{
 const disabled=new OtlpMetricsExporter({endpoint:"",fetchImpl:async()=>{throw new Error("must not call");}});
 assert.equal(disabled.enabled,false);
 assert.deepEqual(await disabled.flush(new Observability()),{sent:false,reason:"not-configured"});
 const failed=new OtlpMetricsExporter({endpoint:"http://collector:4318",fetchImpl:async()=>new Response("unavailable",{status:503}),logger:{warn(){}}});
 assert.deepEqual(await failed.flush(new Observability()),{sent:false,reason:"export-failed"});
 assert.equal(failed.status.exportFailures,1);
 assert.match(failed.status.lastError,/503/);
});


test("OTLP aggregate counters include traffic beyond the bounded per-route label set",async()=>{
 const telemetry=new Observability();
 for(let i=0;i<250;i++)telemetry.recordRequest({method:"GET",route:"/tenant/record-"+i,status:200,durationMs:75});
 const exporter=new OtlpMetricsExporter({endpoint:"http://collector:4318",instanceId:"bounded-route-test",fetchImpl:async()=>new Response(null,{status:200})});
 const metrics=exporter.payload(telemetry).resourceMetrics[0].scopeMetrics[0].metrics;
 const requests=metrics.find(metric=>metric.name==="eleanor_http_requests").sum.dataPoints;
 assert.equal(requests.length,201);
 assert.equal(requests.find(point=>point.attributes.some(a=>a.key==="scope"&&a.value.stringValue==="all")).asInt,"250");
 const histogram=metrics.find(metric=>metric.name==="eleanor_http_request_duration_ms").histogram.dataPoints.find(point=>point.attributes.some(a=>a.key==="scope"&&a.value.stringValue==="all"));
 assert.equal(histogram.count,"250");
 assert.equal(histogram.bucketCounts.reduce((sum,count)=>sum+Number(count),0),250);
});


test("worker fleet telemetry exports bounded task, heartbeat, lease, circuit, and latency metrics",async()=>{
 const {WorkerFleetObservability}=await import("../src/observability.mjs");
 let now=1_700_000_000_000;const fleet=new WorkerFleetObservability({now:()=>now,maxSkills:2});
 fleet.recordHeartbeat(true);fleet.recordQueueSnapshot({queued:125,oldestQueuedAgeSeconds:420});fleet.recordClaim("memory.search",120);fleet.recordTask("completed","memory.search",340);fleet.recordClaim("reasoning.synthesize",20);fleet.recordTask("failed","reasoning.synthesize",800);fleet.recordLeaseRenewalFailure();fleet.recordCircuitDenied();fleet.recordHeartbeat(false);now+=5000;
 const snapshot=fleet.snapshot();assert.equal(snapshot.inFlight,0);assert.equal(snapshot.queueDepth,125);assert.equal(snapshot.oldestQueuedAgeSeconds,420);assert.equal(snapshot.lastHeartbeatAt,1_700_000_000_000);assert.equal(snapshot.totals.claimed,2);assert.equal(snapshot.totals.completed,1);assert.equal(snapshot.totals.failed,1);assert.equal(snapshot.totals.heartbeatFailure,1);assert.equal(snapshot.totals.leaseRenewalFailures,1);assert.equal(snapshot.totals.circuitDenied,1);assert.equal(snapshot.queueWait.count,2);assert.equal(snapshot.execution.count,2);
 const exposition=fleet.prometheus();assert.ok(exposition.includes('eleanor_worker_tasks_total{outcome="completed"} 1'));assert.ok(exposition.includes("eleanor_worker_execution_duration_ms_count 2"));assert.ok(exposition.includes("eleanor_worker_queue_depth 125"));assert.ok(exposition.includes("eleanor_worker_oldest_queued_age_seconds 420"));
 assert.ok(exposition.includes('eleanor_worker_skill_tasks_total{skill="memory.search",outcome="completed"} 1'));assert.ok(exposition.includes(String.fromCharCode(10)));
 const exporter=new OtlpMetricsExporter({endpoint:"http://collector:4318",serviceName:"eleanor-ridge-worker",instanceId:"worker-fleet-test",now:()=>now});
 const metrics=exporter.payload(fleet).resourceMetrics[0].scopeMetrics[0].metrics;assert.ok(metrics.some(m=>m.name==="eleanor_worker_tasks"));assert.ok(metrics.some(m=>m.name==="eleanor_worker_in_flight_tasks"));assert.equal(metrics.find(m=>m.name==="eleanor_worker_queue_depth").gauge.dataPoints[0].asDouble,125);assert.equal(metrics.find(m=>m.name==="eleanor_worker_oldest_queued_age_seconds").gauge.dataPoints[0].asDouble,420);assert.ok(metrics.some(m=>m.name==="eleanor_worker_last_heartbeat_timestamp_seconds"));assert.ok(metrics.some(m=>m.name==="eleanor_worker_queue_wait_duration_ms"));assert.ok(metrics.some(m=>m.name==="eleanor_worker_execution_duration_ms"));
 const skillMetric=metrics.find(m=>m.name==="eleanor_worker_skill_tasks");assert.ok(skillMetric);assert.equal(skillMetric.sum.dataPoints.length,8);assert.ok(skillMetric.sum.dataPoints.some(p=>p.attributes.some(a=>a.key==="skill"&&a.value.stringValue==="memory.search")));
});

test("OTLP trace exporter preserves W3C parentage, resource identity, attributes, and status",async()=>{
 let request;let now=1_700_000_000_000;
 const exporter=new OtlpTraceExporter({endpoint:"https://collector.example.test/otlp",serviceName:"eleanor-ridge-worker",instanceId:"worker-trace-test",now:()=>now,fetchImpl:async(url,options)=>{request={url,options};return new Response(null,{status:200});}});
 const span=exporter.startSpan({traceId:"0123456789abcdef0123456789abcdef",spanId:"1111111111111111",parentSpanId:"0123456789abcdef",name:"worker.task test.echo",kind:1,attributes:{"eleanor.task.id":"task-trace-1","messaging.operation":"process"}});
 now+=125;span.end({attributes:{"eleanor.task.outcome":"completed"},statusCode:1});
 assert.equal(exporter.status.queuedSpans,1);
 assert.deepEqual(await exporter.flush(),{sent:1});
 assert.equal(request.url,"https://collector.example.test/otlp/v1/traces");
 const payload=JSON.parse(request.options.body);const resource=payload.resourceSpans[0];
 assert.equal(resource.resource.attributes.find(a=>a.key==="service.name").value.stringValue,"eleanor-ridge-worker");
 const emitted=resource.scopeSpans[0].spans[0];
 assert.equal(emitted.traceId,"0123456789abcdef0123456789abcdef");
 assert.equal(emitted.parentSpanId,"0123456789abcdef");
 assert.equal(emitted.spanId,"1111111111111111");
 assert.equal(emitted.name,"worker.task test.echo");
 assert.equal(emitted.status.code,1);
 assert.equal(emitted.attributes.find(a=>a.key==="eleanor.task.outcome").value.stringValue,"completed");
 assert.equal(exporter.status.queuedSpans,0);
});

test("OTLP trace exporter bounds memory, retries failed batches, and stays disabled without endpoint",async()=>{
 const disabled=new OtlpTraceExporter({endpoint:""});assert.equal(disabled.enabled,false);assert.deepEqual(await disabled.flush(),{sent:0,reason:"not-configured"});
 let calls=0;const exporter=new OtlpTraceExporter({endpoint:"http://collector:4318",maxQueue:64,fetchImpl:async()=>{calls++;return new Response("unavailable",{status:503});},logger:{warn(){}}});
 for(let i=0;i<70;i++){const span=exporter.startSpan({name:"bounded.span"});span.end();}
 assert.equal(exporter.status.queuedSpans,64);assert.equal(exporter.status.droppedSpans,6);
 const failed=await exporter.flush();assert.equal(failed.reason,"export-failed");assert.equal(calls,1);assert.equal(exporter.status.queuedSpans,64);assert.equal(exporter.status.exportFailures,1);
});


test("OTLP log exporter preserves service identity, severity, trace correlation, and redaction",async()=>{
 let request;let now=1_700_000_000_000;
 const exporter=new OtlpLogsExporter({endpoint:"https://collector.example.test/otlp",serviceName:"eleanor-ridge-worker",instanceId:"worker-log-test",environment:"test",now:()=>now,headers:"x-collector-key=collector-secret",fetchImpl:async(url,options)=>{request={url,options};return new Response(null,{status:200});}});
 const lines=[];const logger=createStructuredLogger({service:"eleanor-ridge-worker",write:line=>lines.push(JSON.parse(line)),exporter});
 logger.error("Worker task failed",{traceId:"0123456789abcdef0123456789abcdef",spanId:"1111111111111111",taskId:"task-1",authorization:"Bearer private-token",error:"sk-proj-abcdefghijklmnopqrstuvwxyz"});
 assert.equal(lines.length,1);assert.equal(lines[0].authorization,"[REDACTED]");assert.doesNotMatch(lines[0].error,/sk-proj/);
 assert.equal(exporter.status.queuedRecords,1);
 assert.deepEqual(await exporter.flush(),{sent:1});
 assert.equal(request.url,"https://collector.example.test/otlp/v1/logs");
 assert.equal(request.options.headers["x-collector-key"],"collector-secret");
 const resource=JSON.parse(request.options.body).resourceLogs[0];
 assert.equal(resource.resource.attributes.find(a=>a.key==="service.name").value.stringValue,"eleanor-ridge-worker");
 assert.equal(resource.resource.attributes.find(a=>a.key==="service.instance.id").value.stringValue,"worker-log-test");
 const log=resource.scopeLogs[0].logRecords[0];
 assert.equal(log.severityText,"ERROR");assert.equal(log.severityNumber,17);
 assert.equal(log.traceId,"0123456789abcdef0123456789abcdef");assert.equal(log.spanId,"1111111111111111");
 assert.equal(log.body.stringValue,"Worker task failed");
 assert.equal(log.attributes.find(a=>a.key==="authorization").value.stringValue,"[REDACTED]");
 assert.doesNotMatch(JSON.stringify(log),/private-token|sk-proj/);
 assert.equal(exporter.status.queuedRecords,0);
});

test("OTLP log exporter bounds memory, retries failed batches, and stays disabled without endpoint",async()=>{
 const disabled=new OtlpLogsExporter({endpoint:""});assert.equal(disabled.enabled,false);assert.deepEqual(await disabled.flush(),{sent:0,reason:"not-configured"});
 let calls=0;const exporter=new OtlpLogsExporter({endpoint:"http://collector:4318",maxQueue:64,fetchImpl:async()=>{calls++;return new Response("unavailable",{status:503});}});
 for(let i=0;i<70;i++)exporter.record({message:"bounded log",level:"info",timestamp:new Date().toISOString()});
 assert.equal(exporter.status.queuedRecords,64);assert.equal(exporter.status.droppedRecords,6);
 assert.deepEqual(await exporter.flush(),{sent:0,reason:"export-failed"});assert.equal(calls,1);assert.equal(exporter.status.queuedRecords,64);assert.equal(exporter.status.exportFailures,1);
});
