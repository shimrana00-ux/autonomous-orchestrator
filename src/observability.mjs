import { randomUUID } from "node:crypto";

const LATENCY_BUCKETS=[50,100,250,500,1000,2500,5000,10000];
const MAX_SAMPLES=10000;
const SLO_WINDOW_MS=15*60*1000;

export function traceContext(headers={}) {
  const raw=String(headers.traceparent||"");
  const match=/^00-([0-9a-f]{32})-([0-9a-f]{16})-([0-9a-f]{2})$/i.exec(raw);
  const validMatch=match&&match[1]!=="00000000000000000000000000000000"&&match[2]!=="0000000000000000";
  const traceId=validMatch?match[1].toLowerCase():randomUUID().replaceAll("-","");
  const parentSpanId=validMatch?match[2].toLowerCase():null;
  const requestId=typeof headers["x-request-id"]==="string"&&/^[a-zA-Z0-9._:-]{1,128}$/.test(headers["x-request-id"])?headers["x-request-id"]:randomUUID();
  return {traceId,spanId:randomUUID().replaceAll("-","").slice(0,16),parentSpanId,requestId};
}

export function childTraceparent(traceId){
  if(typeof traceId!=="string"||! /^[0-9a-f]{32}$/i.test(traceId))return null;
  return `00-${traceId.toLowerCase()}-${randomUUID().replaceAll("-","").slice(0,16)}-01`;
}


function traceAttribute(key,value){
  if(value===null||value===undefined)return null;
  if(typeof value==="boolean")return {key,value:{boolValue:value}};
  if(typeof value==="number"&&Number.isFinite(value))return Number.isInteger(value)?{key,value:{intValue:String(value)}}:{key,value:{doubleValue:value}};
  return {key,value:{stringValue:String(value).slice(0,500)}};
}

export class OtlpTraceExporter {
  constructor({endpoint=process.env.OTEL_EXPORTER_OTLP_TRACES_ENDPOINT||process.env.OTEL_EXPORTER_OTLP_ENDPOINT||"",headers=process.env.OTEL_EXPORTER_OTLP_HEADERS||"",serviceName="eleanor-ridge-super-intelligence",environment=process.env.NODE_ENV||"production",instanceId=randomUUID(),fetchImpl=fetch,now=()=>Date.now(),logger=createStructuredLogger(),timeoutMs=5000,maxQueue=2048}={}){
    const endpointValue=String(endpoint).trim();this.endpoint=endpointValue.endsWith("/")?endpointValue.slice(0,-1):endpointValue;this.headers=Object.fromEntries(String(headers).split(",").map(part=>part.trim()).filter(Boolean).map(part=>{const index=part.indexOf("=");return index>0?[part.slice(0,index).trim(),part.slice(index+1).trim()]:["",""]}).filter(([key])=>key));
    this.serviceName=serviceName;this.environment=environment;this.instanceId=instanceId;this.fetch=fetchImpl;this.now=now;this.logger=logger;this.timeoutMs=timeoutMs;this.maxQueue=Math.max(64,Math.min(10000,maxQueue));this.spans=[];this.timer=null;this.inFlight=null;this.lastSuccessAt=null;this.lastError=null;this.exportFailures=0;this.droppedSpans=0;
  }
  get enabled(){return Boolean(this.endpoint);}
  get status(){return {enabled:this.enabled,protocol:"otlp-http-json",instanceId:this.instanceId,queuedSpans:this.spans.length,droppedSpans:this.droppedSpans,lastSuccessAt:this.lastSuccessAt,lastError:this.lastError,exportFailures:this.exportFailures};}
  #url(){if(!this.endpoint)return null;return this.endpoint.endsWith("/v1/traces")?this.endpoint:this.endpoint+"/v1/traces";}
  startSpan({traceId=randomUUID().replaceAll("-",""),spanId=null,parentSpanId=null,name="internal",kind=1,attributes={}}={}){
    const validTrace=/^[0-9a-f]{32}$/i.test(String(traceId))?String(traceId).toLowerCase():randomUUID().replaceAll("-","");
    const validParent=/^[0-9a-f]{16}$/i.test(String(parentSpanId||""))?String(parentSpanId).toLowerCase():null;
    const validSpan=/^[0-9a-f]{16}$/i.test(String(spanId||""))?String(spanId).toLowerCase():randomUUID().replaceAll("-","").slice(0,16);
    const span={traceId:validTrace,spanId:validSpan,parentSpanId:validParent,name:String(name).slice(0,200),kind,startTime:this.now(),attributes:{...attributes},ended:false};
    return {traceId:span.traceId,spanId:span.spanId,end:({attributes:finalAttributes={},statusCode=1,statusMessage=""}={})=>{
      if(span.ended)return;span.ended=true;span.endTime=Math.max(span.startTime,this.now());span.attributes={...span.attributes,...finalAttributes};span.statusCode=statusCode;span.statusMessage=String(statusMessage||"").slice(0,200);this.recordSpan(span);
    }};
  }
  recordSpan(span){
    if(!this.enabled)return false;
    if(!span||!/^[0-9a-f]{32}$/i.test(String(span.traceId||""))||!/^[0-9a-f]{16}$/i.test(String(span.spanId||"")))return false;
    if(this.spans.length>=this.maxQueue){this.spans.shift();this.droppedSpans++;}
    this.spans.push({...span});return true;
  }
  payload(spans=this.spans){
    const now=BigInt(Math.trunc(this.now()))*1000000n;
    return {resourceSpans:[{resource:{attributes:[{key:"service.name",value:{stringValue:this.serviceName}},{key:"service.instance.id",value:{stringValue:this.instanceId}},{key:"deployment.environment.name",value:{stringValue:this.environment}}]},scopeSpans:[{scope:{name:"eleanor-ridge.tracing",version:"1.0.0"},spans:spans.map(span=>({traceId:span.traceId.toLowerCase(),spanId:span.spanId.toLowerCase(),...(span.parentSpanId?{parentSpanId:span.parentSpanId.toLowerCase()}:{}),name:span.name,kind:span.kind||1,startTimeUnixNano:(BigInt(Math.trunc(span.startTime))*1000000n).toString(),endTimeUnixNano:(BigInt(Math.trunc(span.endTime??this.now()))*1000000n).toString(),attributes:Object.entries(span.attributes||{}).map(([key,value])=>traceAttribute(key,value)).filter(Boolean),status:{code:span.statusCode||1,...(span.statusMessage?{message:span.statusMessage}:{})}}))}]}]};
  }
  async flush(){
    if(!this.enabled)return {sent:0,reason:"not-configured"};
    if(this.inFlight)return this.inFlight;
    if(!this.spans.length)return {sent:0,reason:"empty"};
    const batch=this.spans.splice(0,Math.min(256,this.spans.length)),controller=new AbortController(),timer=setTimeout(()=>controller.abort(),this.timeoutMs);timer.unref?.();
    this.inFlight=(async()=>{
      try{const response=await this.fetch(this.#url(),{method:"POST",headers:{"content-type":"application/json",...this.headers},body:JSON.stringify(this.payload(batch)),signal:controller.signal});if(!response.ok)throw new Error("OTLP trace collector returned HTTP "+response.status);this.lastSuccessAt=new Date(this.now()).toISOString();this.lastError=null;return {sent:batch.length};}
      catch(error){this.exportFailures++;this.lastError=String(error?.message||error).slice(0,240);this.spans=[...batch,...this.spans].slice(0,this.maxQueue);this.logger.warn("OTLP trace export failed",{instanceId:this.instanceId,error:this.lastError,exportFailures:this.exportFailures});return {sent:0,reason:"export-failed"};}
      finally{clearTimeout(timer);this.inFlight=null;}
    })();return this.inFlight;
  }
  start({intervalMs=Number(process.env.OTEL_TRACE_EXPORT_INTERVAL_MS||5000)}={}){
    if(!this.enabled||this.timer)return this;const interval=Math.max(1000,Math.min(60000,Number(intervalMs)||5000));this.timer=setInterval(()=>{void this.flush();},interval);this.timer.unref?.();return this;
  }
  async shutdown(){if(this.timer)clearInterval(this.timer);this.timer=null;for(let attempt=0;attempt<8&&this.spans.length;attempt++){const result=await this.flush();if(result.reason==="export-failed")break;}return this.status;}
}

export function normalizeRoute(pathname) {
  const parts=String(pathname||"/").split("?")[0].split("/");
  const dynamicParents=new Set(["tasks","queue","dead-letters"]);
  const staticQueueSegments=new Set(["claim","run","renew","complete","fail"]);
  return parts.map((part,index)=>{
    if(!part)return part;
    if(index>0&&dynamicParents.has(parts[index-1])&&!(parts[index-1]==="queue"&&staticQueueSegments.has(part))&&!(parts[index-1]==="tasks"&&part==="run"))return ":id";
    if(/^\d+$/.test(part)||/^[0-9a-f]{8}-[0-9a-f-]{27,}$/i.test(part))return ":id";
    if(part.length>64)return ":segment";
    return part;
  }).join("/")||"/";
}

function redactLogValue(value,key="") {
  if(/authorization|token|secret|password|api[_-]?key|service[_-]?role/i.test(key))return "[REDACTED]";
  if(typeof value==="string")return value.slice(0,500).replace(/\bBearer\s+[^\s,;]+/gi,"Bearer [REDACTED]").replace(/\bsk-[A-Za-z0-9_-]{12,}\b/g,"[REDACTED]").replace(/\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b/g,"[REDACTED]");
  if(Array.isArray(value))return value.slice(0,50).map(item=>redactLogValue(item));
  if(value&&typeof value==="object")return Object.fromEntries(Object.entries(value).slice(0,50).map(([name,item])=>[name,redactLogValue(item,name)]));
  return value;
}

export class OtlpLogsExporter {
  constructor({endpoint=process.env.OTEL_EXPORTER_OTLP_LOGS_ENDPOINT||process.env.OTEL_EXPORTER_OTLP_ENDPOINT||"",headers=process.env.OTEL_EXPORTER_OTLP_HEADERS||"",serviceName="eleanor-ridge-super-intelligence",environment=process.env.NODE_ENV||"production",instanceId=randomUUID(),fetchImpl=fetch,now=()=>Date.now(),timeoutMs=5000,maxQueue=10000}={}) {
    this.endpoint=String(endpoint).trim().replace(/\\/$/,"");
    this.headers=Object.fromEntries(String(headers).split(",").map(part=>part.trim()).filter(Boolean).map(part=>{const index=part.indexOf("=");return index>0?[part.slice(0,index).trim(),part.slice(index+1).trim()]:["",""]}).filter(([key])=>key));
    this.serviceName=serviceName;this.environment=environment;this.instanceId=instanceId;this.fetch=fetchImpl;this.now=now;this.timeoutMs=timeoutMs;this.maxQueue=Math.max(64,Math.min(50000,maxQueue));this.records=[];this.timer=null;this.inFlight=null;this.lastSuccessAt=null;this.lastError=null;this.exportFailures=0;this.droppedRecords=0;
  }
  get enabled(){return Boolean(this.endpoint);}
  get status(){return {enabled:this.enabled,protocol:"otlp-http-json",instanceId:this.instanceId,queuedRecords:this.records.length,droppedRecords:this.droppedRecords,lastSuccessAt:this.lastSuccessAt,lastError:this.lastError,exportFailures:this.exportFailures};}
  #url(){if(!this.endpoint)return null;return this.endpoint.endsWith("/v1/logs")?this.endpoint:this.endpoint+"/v1/logs";}
  record(record){
    if(!this.enabled)return false;
    if(!record||typeof record.message!=="string")return false;
    if(this.records.length>=this.maxQueue){this.records.shift();this.droppedRecords++;}
    this.records.push({...record});return true;
  }
  payload(records=this.records){
    const severity={debug:5,info:9,warn:13,error:17};
    const attributes=record=>Object.entries(record).filter(([key,value])=>!["timestamp","level","service","message","traceId","spanId"].includes(key)&&value!==undefined&&value!==null).map(([key,value])=>traceAttribute(key,typeof value==="object"?JSON.stringify(value):value)).filter(Boolean);
    return {resourceLogs:[{resource:{attributes:[{key:"service.name",value:{stringValue:this.serviceName}},{key:"service.instance.id",value:{stringValue:this.instanceId}},{key:"deployment.environment.name",value:{stringValue:this.environment}}]},scopeLogs:[{scope:{name:"eleanor-ridge.structured-logging",version:"1.0.0"},logRecords:records.map(record=>{const timestamp=Date.parse(record.timestamp)||this.now();return {timeUnixNano:(BigInt(timestamp)*1000000n).toString(),observedTimeUnixNano:(BigInt(Math.trunc(this.now()))*1000000n).toString(),severityNumber:severity[record.level]||9,severityText:String(record.level||"info").toUpperCase(),body:{stringValue:String(record.message).slice(0,1000)},attributes:attributes(record),...( /^[0-9a-f]{32}$/i.test(String(record.traceId||""))?{traceId:String(record.traceId).toLowerCase()}:{}),...( /^[0-9a-f]{16}$/i.test(String(record.spanId||""))?{spanId:String(record.spanId).toLowerCase()}:{})};})}]}]};
  }
  async flush(){
    if(!this.enabled)return {sent:0,reason:"not-configured"};
    if(this.inFlight)return this.inFlight;
    if(!this.records.length)return {sent:0,reason:"empty"};
    const batch=this.records.splice(0,Math.min(256,this.records.length)),controller=new AbortController(),timer=setTimeout(()=>controller.abort(),this.timeoutMs);timer.unref?.();
    this.inFlight=(async()=>{try{const response=await this.fetch(this.#url(),{method:"POST",headers:{"content-type":"application/json",...this.headers},body:JSON.stringify(this.payload(batch)),signal:controller.signal});if(!response.ok)throw new Error("OTLP log collector returned HTTP "+response.status);this.lastSuccessAt=new Date(this.now()).toISOString();this.lastError=null;return {sent:batch.length};}catch(error){this.exportFailures++;this.lastError=String(error?.message||error).slice(0,240);this.records=[...batch,...this.records].slice(0,this.maxQueue);return {sent:0,reason:"export-failed"};}finally{clearTimeout(timer);this.inFlight=null;}})();return this.inFlight;
  }
  start({intervalMs=Number(process.env.OTEL_LOG_EXPORT_INTERVAL_MS||5000)}={}){if(!this.enabled||this.timer)return this;this.timer=setInterval(()=>{void this.flush();},Math.max(1000,Math.min(60000,Number(intervalMs)||5000)));this.timer.unref?.();return this;}
  async shutdown(){if(this.timer)clearInterval(this.timer);this.timer=null;for(let attempt=0;attempt<8&&this.records.length;attempt++){const result=await this.flush();if(result.reason==="export-failed")break;}return this.status;}
}

export function createStructuredLogger({service="eleanor-ridge-super-intelligence",write=line=>process.stdout.write(line+"\\n"),exporter=null}={}) {
  const emit=(level,message,attributes={})=>{
    const safeAttributes=attributes&&typeof attributes==="object"?redactLogValue(attributes):{};
    const record={timestamp:new Date().toISOString(),level,service,message:String(message).slice(0,240),...safeAttributes};
    write(JSON.stringify(record));
    exporter?.record(record);
  };
  return Object.freeze({
    debug:(message,attributes)=>emit("debug",message,attributes),
    info:(message,attributes)=>emit("info",message,attributes),
    warn:(message,attributes)=>emit("warn",message,attributes),
    error:(message,attributes)=>emit("error",message,attributes)
  });
}

export class Observability {
  #samples=[];
  #routes=new Map();
  #totals={requests:0,errors:0,serverErrors:0,aborted:0};
  #aggregate={requests:0,errors:0,serverErrors:0,totalDurationMs:0,buckets:Object.fromEntries(LATENCY_BUCKETS.map(bucket=>[bucket,0]))};
  constructor({now=()=>Date.now(),sloTarget=0.999,latencyTargetMs=1000,windowMs=SLO_WINDOW_MS}={}) {
    if(!Number.isFinite(sloTarget)||sloTarget<=0||sloTarget>=1)throw new RangeError("SLO availability target must be greater than 0 and less than 1.");
    if(!Number.isFinite(latencyTargetMs)||latencyTargetMs<=0||!Number.isFinite(windowMs)||windowMs<1000)throw new RangeError("SLO latency target and window must be positive.");
    this.now=now;this.sloTarget=sloTarget;this.latencyTargetMs=latencyTargetMs;this.windowMs=windowMs;
  }
  recordRequest({method="GET",route="/",status=500,durationMs=0,aborted=false,traceId=null}={}) {
    const now=this.now(),safeMethod=/^[A-Z]{1,12}$/.test(method)?method:"OTHER",safeRoute=normalizeRoute(route);
    const latency=Math.max(0,Number.isFinite(durationMs)?durationMs:0),code=Math.max(100,Math.min(599,Number(status)||500));
    const sample={at:now,method:safeMethod,route:safeRoute,status:code,durationMs:latency,aborted:Boolean(aborted)};
    this.#samples.push(sample);
    if(this.#samples.length>MAX_SAMPLES)this.#samples.splice(0,this.#samples.length-MAX_SAMPLES);
    this.#totals.requests++;if(code>=400)this.#totals.errors++;if(code>=500)this.#totals.serverErrors++;if(aborted)this.#totals.aborted++;
    this.#aggregate.requests++;if(code>=400)this.#aggregate.errors++;if(code>=500)this.#aggregate.serverErrors++;this.#aggregate.totalDurationMs+=latency;for(const bucket of LATENCY_BUCKETS)if(latency<=bucket)this.#aggregate.buckets[bucket]++;
    const key=safeMethod+" "+safeRoute;
    let routeStats=this.#routes.get(key);
    if(!routeStats&&this.#routes.size<200){routeStats={requests:0,errors:0,serverErrors:0,totalDurationMs:0,buckets:Object.fromEntries(LATENCY_BUCKETS.map(bucket=>[bucket,0]))};this.#routes.set(key,routeStats);}
    if(routeStats){routeStats.requests++;if(code>=400)routeStats.errors++;if(code>=500)routeStats.serverErrors++;routeStats.totalDurationMs+=latency;for(const bucket of LATENCY_BUCKETS)if(latency<=bucket)routeStats.buckets[bucket]++;}
    return {sample,traceId};
  }
  #windowSamples(){const cutoff=this.now()-this.windowMs;return this.#samples.filter(sample=>sample.at>=cutoff);}
  #percentile(samples,p){if(!samples.length)return 0;const sorted=samples.map(s=>s.durationMs).sort((a,b)=>a-b);return Number(sorted[Math.min(sorted.length-1,Math.ceil(p*sorted.length)-1)].toFixed(2));}
  snapshot(){
    const samples=this.#windowSamples(),good=samples.filter(s=>s.status<500&&!s.aborted).length,total=samples.length;
    const availability=total?good/total:1;
    const p95=this.#percentile(samples,.95),p99=this.#percentile(samples,.99);
    const latencyGood=samples.filter(s=>s.durationMs<=this.latencyTargetMs).length;
    return {windowSeconds:Math.floor(this.windowMs/1000),sampledRequests:total,availabilityRatio:Number(availability.toFixed(6)),availabilityTarget:this.sloTarget,availabilityMet:availability>=this.sloTarget,latencyTargetMs:this.latencyTargetMs,latencyGoodRatio:total?Number((latencyGood/total).toFixed(6)):1,latencyMet:p95<=this.latencyTargetMs,p50Ms:this.#percentile(samples,.50),p95Ms:p95,p99Ms:p99,errorBudgetRemainingRatio:Math.max(0,Number(((availability-this.sloTarget)/(1-this.sloTarget)).toFixed(6))),totals:{...this.#totals},windowStartedAt:samples.length?new Date(samples[0].at).toISOString():null};
  }
  aggregateMetrics(){return {...this.#aggregate,buckets:{...this.#aggregate.buckets}};}
  metrics(){
    return [...this.#routes.entries()].map(([route,stats])=>({route,...stats,averageDurationMs:stats.requests?Number((stats.totalDurationMs/stats.requests).toFixed(2)):0}));
  }
  prometheus(){
    const lines=["# HELP eleanor_http_requests_total Total HTTP requests observed by this process.","# TYPE eleanor_http_requests_total counter",`eleanor_http_requests_total ${this.#totals.requests}`,"# HELP eleanor_http_errors_total HTTP responses with status 4xx or 5xx.","# TYPE eleanor_http_errors_total counter",`eleanor_http_errors_total ${this.#totals.errors}`,"# HELP eleanor_http_server_errors_total HTTP responses with status 5xx.","# TYPE eleanor_http_server_errors_total counter",`eleanor_http_server_errors_total ${this.#totals.serverErrors}`,"# HELP eleanor_http_request_duration_ms HTTP request duration histogram in milliseconds.","# TYPE eleanor_http_request_duration_ms histogram"];
    for(const [route,stats] of this.#routes){const [method,path]=route.split(" ",2),labels=`method="${method}",route="${path}"`;for(const bucket of LATENCY_BUCKETS)lines.push(`eleanor_http_request_duration_ms_bucket{${labels},le="${bucket}"} ${stats.buckets[bucket]}`);lines.push(`eleanor_http_request_duration_ms_bucket{${labels},le="+Inf"} ${stats.requests}`,`eleanor_http_request_duration_ms_count{${labels}} ${stats.requests}`,`eleanor_http_request_duration_ms_sum{${labels}} ${stats.totalDurationMs.toFixed(2)}`);}
    const slo=this.snapshot();lines.push("# HELP eleanor_slo_availability_ratio Rolling-window HTTP availability ratio.","# TYPE eleanor_slo_availability_ratio gauge",`eleanor_slo_availability_ratio ${slo.availabilityRatio}`,"# HELP eleanor_slo_latency_p95_ms Rolling-window p95 request latency.","# TYPE eleanor_slo_latency_p95_ms gauge",`eleanor_slo_latency_p95_ms ${slo.p95Ms}`);
    return lines.join("\n")+"\n";
  }
}

export class AlertDispatcher {
  constructor({webhookUrl=process.env.ALERT_WEBHOOK_URL,token=process.env.ALERT_WEBHOOK_TOKEN,fetchImpl=fetch,now=()=>Date.now(),cooldownMs=300000,logger=createStructuredLogger()}={}) {
    this.url=null;this.token=token;this.fetch=fetchImpl;this.now=now;this.cooldownMs=cooldownMs;this.logger=logger;this.lastSent=new Map();
    if(webhookUrl){const parsed=new URL(webhookUrl);if(parsed.protocol!=="https:")throw new Error("ALERT_WEBHOOK_URL must use HTTPS.");this.url=parsed.toString();}
  }
  async sendAlert(name,details={}){
    if(!this.url)return {sent:false,reason:"not-configured"};
    const now=this.now(),last=this.lastSent.get(name)||0;if(now-last<this.cooldownMs)return {sent:false,reason:"cooldown"};
    this.lastSent.set(name,now);
    const controller=new AbortController(),timer=setTimeout(()=>controller.abort(),5000);timer.unref?.();
    try{
      const response=await this.fetch(this.url,{method:"POST",headers:{"content-type":"application/json",...(this.token?{authorization:`Bearer ${this.token}`}:{})},body:JSON.stringify({service:"Eleanor Ridge Super Intelligence",alert:name,occurredAt:new Date(now).toISOString(),details}),signal:controller.signal});
      if(!response.ok)throw new Error(`Alert webhook returned HTTP ${response.status}.`);
      return {sent:true};
    }catch(error){this.logger.error("Alert delivery failed",{alert:name,error:error.message});return {sent:false,reason:"delivery-failed"};}
    finally{clearTimeout(timer);}
  }
  async evaluate(slo){
    const alerts=[];
    if(slo.sampledRequests>=20&&!slo.availabilityMet)alerts.push(await this.sendAlert("availability_slo_breached",{availabilityRatio:slo.availabilityRatio,target:slo.availabilityTarget,sampledRequests:slo.sampledRequests,windowSeconds:slo.windowSeconds}));
    if(slo.sampledRequests>=20&&!slo.latencyMet)alerts.push(await this.sendAlert("latency_slo_breached",{p95Ms:slo.p95Ms,targetMs:slo.latencyTargetMs,sampledRequests:slo.sampledRequests,windowSeconds:slo.windowSeconds}));
    return alerts;
  }
}


export class OtlpMetricsExporter {
  constructor({endpoint=process.env.OTEL_EXPORTER_OTLP_METRICS_ENDPOINT||process.env.OTEL_EXPORTER_OTLP_ENDPOINT||"",headers=process.env.OTEL_EXPORTER_OTLP_HEADERS||"",serviceName="eleanor-ridge-super-intelligence",environment=process.env.NODE_ENV||"production",instanceId=randomUUID(),fetchImpl=fetch,now=()=>Date.now(),logger=createStructuredLogger(),timeoutMs=5000}={}) {
    this.endpoint=String(endpoint).trim().replace(/\/$/,"");
    this.headers=Object.fromEntries(String(headers).split(",").map(part=>part.trim()).filter(Boolean).map(part=>{const index=part.indexOf("=");return index>0?[part.slice(0,index).trim(),part.slice(index+1).trim()]:["",""]}).filter(([key])=>key));
    this.serviceName=serviceName;this.environment=environment;this.instanceId=instanceId;this.fetch=fetchImpl;this.now=now;this.logger=logger;this.timeoutMs=timeoutMs;this.startedAt=this.now();this.timer=null;this.inFlight=null;this.lastSuccessAt=null;this.lastError=null;this.exportFailures=0;
  }
  get enabled(){return Boolean(this.endpoint);}
  get status(){return {enabled:this.enabled,protocol:"otlp-http-json",instanceId:this.instanceId,lastSuccessAt:this.lastSuccessAt,lastError:this.lastError,exportFailures:this.exportFailures};}
  #endpoint(){if(!this.endpoint)return null;return /\/v1\/metrics$/.test(this.endpoint)?this.endpoint:this.endpoint+"/v1/metrics";}
  payload(observability){
    const now=(BigInt(Math.trunc(this.now()))*1000000n).toString(),start=(BigInt(Math.trunc(this.startedAt))*1000000n).toString();
    const resource={attributes:[
      {key:"service.name",value:{stringValue:this.serviceName}},
      {key:"service.instance.id",value:{stringValue:this.instanceId}},
      {key:"deployment.environment.name",value:{stringValue:this.environment}}
    ]};
    const metrics=[],isApi=typeof observability.recordRequest==="function";
    const gauge=(name,description,value,unit="1")=>({name,description,unit,gauge:{dataPoints:[{timeUnixNano:now,asDouble:value}]}});
    if(isApi){const routes=observability.metrics(),aggregate=observability.aggregateMetrics();
    const counter=(name,description,points)=>({name,description,unit:"{request}",sum:{dataPoints:points,aggregationTemporality:2,isMonotonic:true}});
    const routePoints=field=>[{attributes:[{key:"scope",value:{stringValue:"all"}}],startTimeUnixNano:start,timeUnixNano:now,asInt:String(aggregate[field]||0)},...routes.map(item=>{
      const [method,route]=item.route.split(" ",2);
      return {attributes:[{key:"http.request.method",value:{stringValue:method}},{key:"http.route",value:{stringValue:route}}],startTimeUnixNano:start,timeUnixNano:now,asInt:String(item[field]||0)};
    })];
    metrics.push(counter("eleanor_http_requests","Total HTTP requests observed by this service instance.",routePoints("requests")));
    metrics.push(counter("eleanor_http_errors","HTTP responses with status 4xx or 5xx.",routePoints("errors")));
    metrics.push(counter("eleanor_http_server_errors","HTTP responses with status 5xx.",routePoints("serverErrors")));
    const aggregateBuckets=[];let aggregatePrior=0;
    for(const bound of LATENCY_BUCKETS){const cumulative=aggregate.buckets[bound]||0;aggregateBuckets.push(String(Math.max(0,cumulative-aggregatePrior)));aggregatePrior=cumulative;}
    aggregateBuckets.push(String(Math.max(0,aggregate.requests-aggregatePrior)));
    const histogramPoints=[{attributes:[{key:"scope",value:{stringValue:"all"}}],startTimeUnixNano:start,timeUnixNano:now,count:String(aggregate.requests),sum:aggregate.totalDurationMs,explicitBounds:LATENCY_BUCKETS,bucketCounts:aggregateBuckets},...routes.map(item=>{
      const [method,route]=item.route.split(" ",2);let prior=0;
      const bucketCounts=LATENCY_BUCKETS.map(bound=>{const cumulative=item.buckets[bound]||0;const count=Math.max(0,cumulative-prior);prior=cumulative;return String(count);});
      bucketCounts.push(String(Math.max(0,item.requests-prior)));
      return {attributes:[{key:"http.request.method",value:{stringValue:method}},{key:"http.route",value:{stringValue:route}}],startTimeUnixNano:start,timeUnixNano:now,count:String(item.requests),sum:item.totalDurationMs,explicitBounds:LATENCY_BUCKETS,bucketCounts};
    })];
    metrics.push({name:"eleanor_http_request_duration_ms",description:"HTTP request duration distribution in milliseconds.",unit:"ms",histogram:{dataPoints:histogramPoints,aggregationTemporality:2}});
    const slo=observability.snapshot();
    metrics.push(gauge("eleanor_slo_good_requests","Requests counted as available in the rolling SLO window.",Math.round(slo.availabilityRatio*slo.sampledRequests),"{request}"));
    metrics.push(gauge("eleanor_slo_sampled_requests","Requests in the rolling SLO window.",slo.sampledRequests,"{request}"));
    metrics.push(gauge("eleanor_slo_availability_target","Configured rolling availability SLO target.",slo.availabilityTarget));
    metrics.push(gauge("eleanor_slo_latency_p95_ms","Rolling p95 HTTP request latency in milliseconds.",slo.p95Ms,"ms"));
    metrics.push(gauge("eleanor_slo_latency_target_ms","Configured rolling p95 latency target in milliseconds.",slo.latencyTargetMs,"ms"));}
    if(typeof observability.snapshot==="function"&&typeof observability.prometheus==="function"&&typeof observability.recordRequest!=="function"){
      const fleet=observability.snapshot(),fleetCounter=(name,description,points)=>({name,description,unit:"{task}",sum:{dataPoints:points,aggregationTemporality:2,isMonotonic:true}});
      const point=(value,attributes=[])=>({attributes:[{key:"scope",value:{stringValue:"all"}},...attributes],startTimeUnixNano:start,timeUnixNano:now,asInt:String(value)});
      metrics.push(fleetCounter("eleanor_worker_tasks","Worker task lifecycle totals.",["claimed","completed","failed","deferred","leaseLost","unsupported"].map(outcome=>point(fleet.totals[outcome],[{key:"outcome",value:{stringValue:outcome}}]))));
      metrics.push(fleetCounter("eleanor_worker_skill_tasks","Worker task lifecycle totals grouped by bounded skill name.",fleet.skills.flatMap(skill=>["claimed","completed","failed","deferred"].map(outcome=>point(skill[outcome],[{key:"skill",value:{stringValue:skill.skill}},{key:"outcome",value:{stringValue:outcome}}])))));
      metrics.push(gauge("eleanor_worker_in_flight_tasks","Tasks currently in flight.",fleet.inFlight,"{task}"));metrics.push(gauge("eleanor_worker_queue_depth","Sampled queued task count capped at 1000.",fleet.queueDepth,"{task}"));metrics.push(gauge("eleanor_worker_oldest_queued_age_seconds","Age of the oldest task in the sampled queue.",fleet.oldestQueuedAgeSeconds,"s"));metrics.push(gauge("eleanor_worker_last_heartbeat_timestamp_seconds","Unix timestamp of the last successful worker heartbeat.",fleet.lastHeartbeatAt/1000,"s"));
      metrics.push(fleetCounter("eleanor_worker_heartbeats","Worker heartbeat outcomes.",["heartbeatSuccess","heartbeatFailure"].map(result=>point(fleet.totals[result],[{key:"result",value:{stringValue:result}}]))));
      metrics.push(fleetCounter("eleanor_worker_lease_renewal_failures","Failed worker lease renewals.",[point(fleet.totals.leaseRenewalFailures)]));
      metrics.push(fleetCounter("eleanor_worker_circuit_denials","Tasks denied by provider circuit breakers.",[point(fleet.totals.circuitDenied)]));
      for(const [name,h] of [["queue_wait",fleet.queueWait],["execution",fleet.execution]]){let prior=0;const bucketCounts=WORKER_BUCKETS.map(bound=>{const count=Math.max(0,h.buckets[bound]-prior);prior=h.buckets[bound];return String(count)});bucketCounts.push(String(Math.max(0,h.count-prior)));metrics.push({name:"eleanor_worker_"+name+"_duration_ms",description:"Worker "+name.replace("_"," ")+" duration distribution in milliseconds.",unit:"ms",histogram:{aggregationTemporality:2,dataPoints:[{attributes:[{key:"scope",value:{stringValue:"all"}}],startTimeUnixNano:start,timeUnixNano:now,count:String(h.count),sum:h.sumMs,explicitBounds:WORKER_BUCKETS,bucketCounts}]}});}
    }
    return {resourceMetrics:[{resource,scopeMetrics:[{scope:{name:"eleanor-ridge.observability",version:"1.0.0"},metrics}]}]};
  }
  async flush(observability){
    if(!this.enabled)return {sent:false,reason:"not-configured"};
    if(this.inFlight)return this.inFlight;
    const controller=new AbortController(),timer=setTimeout(()=>controller.abort(),this.timeoutMs);timer.unref?.();
    this.inFlight=(async()=>{
      try{
        const response=await this.fetch(this.#endpoint(),{method:"POST",headers:{"content-type":"application/json",...this.headers},body:JSON.stringify(this.payload(observability)),signal:controller.signal});
        if(!response.ok)throw new Error("OTLP collector returned HTTP "+response.status);
        this.lastSuccessAt=new Date(this.now()).toISOString();this.lastError=null;return {sent:true};
      }catch(error){
        this.exportFailures++;this.lastError=String(error?.message||error).slice(0,240);
        this.logger.warn("OTLP metrics export failed",{instanceId:this.instanceId,error:this.lastError,exportFailures:this.exportFailures});
        return {sent:false,reason:"export-failed"};
      }finally{clearTimeout(timer);this.inFlight=null;}
    })();
    return this.inFlight;
  }
  start(observability,{intervalMs=Number(process.env.OTEL_METRIC_EXPORT_INTERVAL_MS||15000)}={}){
    if(!this.enabled||this.timer)return this;
    const interval=Math.max(5000,Math.min(60000,Number(intervalMs)||15000));
    this.timer=setInterval(()=>{void this.flush(observability);},interval);this.timer.unref?.();
    void this.flush(observability);return this;
  }
  async shutdown(observability){if(this.timer)clearInterval(this.timer);this.timer=null;return this.flush(observability);}
}


const WORKER_BUCKETS=[50,100,250,500,1000,2500,5000,10000];
export class WorkerFleetObservability {
  constructor({now=()=>Date.now(),maxSkills=100}={}) {
    this.now=now;this.maxSkills=maxSkills;this.startedAt=now();
    this.totals={claimed:0,completed:0,failed:0,deferred:0,leaseLost:0,unsupported:0,heartbeatSuccess:0,heartbeatFailure:0,leaseRenewalFailures:0,circuitDenied:0};
    this.inFlight=0;this.queueDepth=0;this.oldestQueuedAgeSeconds=0;this.lastHeartbeatAt=0;this.skills=new Map();this.queueWait={count:0,sum:0,buckets:Object.fromEntries(WORKER_BUCKETS.map(x=>[x,0]))};
    this.execution={count:0,sum:0,buckets:Object.fromEntries(WORKER_BUCKETS.map(x=>[x,0]))};
  }
  #skill(name){const safe=typeof name==="string"&&/^[a-zA-Z0-9._-]{1,80}$/.test(name)?name:"other";if(!this.skills.has(safe)&&this.skills.size<this.maxSkills)this.skills.set(safe,{claimed:0,completed:0,failed:0,deferred:0});return this.skills.get(safe)||null;}
  #observe(histogram,value){const ms=Math.max(0,Number.isFinite(value)?value:0);histogram.count++;histogram.sum+=ms;for(const bound of WORKER_BUCKETS)if(ms<=bound)histogram.buckets[bound]++;}
  recordClaim(skill,queueWaitMs=0){this.totals.claimed++;this.inFlight++;const s=this.#skill(skill);if(s)s.claimed++;if(Number.isFinite(queueWaitMs)&&queueWaitMs>=0)this.#observe(this.queueWait,queueWaitMs);}
  recordTask(outcome,skill,durationMs=0){this.inFlight=Math.max(0,this.inFlight-1);const normalized=["completed","failed","deferred","leaseLost","unsupported"].includes(outcome)?outcome:"failed";this.totals[normalized]++;const s=this.#skill(skill);if(s&&["completed","failed","deferred"].includes(normalized))s[normalized]++;if(normalized==="completed"||normalized==="failed")this.#observe(this.execution,durationMs);}
  recordHeartbeat(success){this.totals[success?"heartbeatSuccess":"heartbeatFailure"]++;if(success)this.lastHeartbeatAt=this.now();}
  recordQueueSnapshot({queued=0,oldestQueuedAgeSeconds=0}={}){this.queueDepth=Math.max(0,Math.min(1000,Math.floor(Number(queued)||0)));this.oldestQueuedAgeSeconds=Math.max(0,Number(oldestQueuedAgeSeconds)||0); }
  recordLeaseRenewalFailure(){this.totals.leaseRenewalFailures++;}
  recordCircuitDenied(){this.totals.circuitDenied++;}
  snapshot(){return {uptimeSeconds:Math.max(0,Math.floor((this.now()-this.startedAt)/1000)),inFlight:this.inFlight,queueDepth:this.queueDepth,oldestQueuedAgeSeconds:this.oldestQueuedAgeSeconds,lastHeartbeatAt:this.lastHeartbeatAt,totals:{...this.totals},skills:[...this.skills.entries()].map(([skill,stats])=>({skill,...stats})),queueWait:{count:this.queueWait.count,sumMs:Number(this.queueWait.sum.toFixed(2)),buckets:{...this.queueWait.buckets}},execution:{count:this.execution.count,sumMs:Number(this.execution.sum.toFixed(2)),buckets:{...this.execution.buckets}}};}
  prometheus(){const s=this.snapshot(),lines=["# HELP eleanor_worker_tasks_total Worker task outcomes.","# TYPE eleanor_worker_tasks_total counter"];for(const key of ["claimed","completed","failed","deferred","leaseLost","unsupported"])lines.push(`eleanor_worker_tasks_total{outcome="${key}"} ${s.totals[key]}`);for(const skill of s.skills)for(const outcome of ["claimed","completed","failed","deferred"])lines.push(`eleanor_worker_skill_tasks_total{skill="${skill.skill}",outcome="${outcome}"} ${skill[outcome]}`);lines.push("# HELP eleanor_worker_in_flight_tasks Current tasks executing or being settled.","# TYPE eleanor_worker_in_flight_tasks gauge",`eleanor_worker_in_flight_tasks ${s.inFlight}`,"# HELP eleanor_worker_queue_depth Sampled queued task count (capped at 1000).","# TYPE eleanor_worker_queue_depth gauge",`eleanor_worker_queue_depth ${s.queueDepth}`,"# HELP eleanor_worker_oldest_queued_age_seconds Age of the oldest task in the sampled queue.","# TYPE eleanor_worker_oldest_queued_age_seconds gauge",`eleanor_worker_oldest_queued_age_seconds ${s.oldestQueuedAgeSeconds}`,"# HELP eleanor_worker_last_heartbeat_timestamp_seconds Unix timestamp of the last successful worker heartbeat.","# TYPE eleanor_worker_last_heartbeat_timestamp_seconds gauge",`eleanor_worker_last_heartbeat_timestamp_seconds ${s.lastHeartbeatAt/1000}`,"# HELP eleanor_worker_heartbeat_total Worker heartbeat outcomes.","# TYPE eleanor_worker_heartbeat_total counter",`eleanor_worker_heartbeat_total{result="success"} ${s.totals.heartbeatSuccess}`,`eleanor_worker_heartbeat_total{result="failure"} ${s.totals.heartbeatFailure}`,"# HELP eleanor_worker_lease_renewal_failures_total Failed lease renewals.","# TYPE eleanor_worker_lease_renewal_failures_total counter",`eleanor_worker_lease_renewal_failures_total ${s.totals.leaseRenewalFailures}`,"# HELP eleanor_worker_circuit_denials_total Tasks deferred by provider circuit breakers.","# TYPE eleanor_worker_circuit_denials_total counter",`eleanor_worker_circuit_denials_total ${s.totals.circuitDenied}`);for(const [name,h] of [["queue_wait",s.queueWait],["execution",s.execution]]){lines.push(`# HELP eleanor_worker_${name}_duration_ms Worker ${name.replace("_"," ")} duration histogram.`,`# TYPE eleanor_worker_${name}_duration_ms histogram`);let prior=0;for(const bound of WORKER_BUCKETS){const count=h.buckets[bound]-prior;prior=h.buckets[bound];lines.push(`eleanor_worker_${name}_duration_ms_bucket{le="${bound}"} ${count}`);}lines.push(`eleanor_worker_${name}_duration_ms_bucket{le="+Inf"} ${h.count-prior}`,`eleanor_worker_${name}_duration_ms_count ${h.count}`,`eleanor_worker_${name}_duration_ms_sum ${h.sumMs.toFixed(2)}`);}return lines.join(String.fromCharCode(10))+String.fromCharCode(10);}
}
