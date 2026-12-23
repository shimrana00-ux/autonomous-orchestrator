import { childTraceparent } from "./observability.mjs";
export class OpenAICompatibleEmbeddings {
  constructor({ apiKey = process.env.OPENAI_API_KEY, model = process.env.EMBEDDING_MODEL || "text-embedding-3-small", baseUrl = process.env.EMBEDDING_BASE_URL || "https://api.openai.com/v1", fetchImpl=fetch, tracer=null } = {}) {
    if (!apiKey) throw new Error("OPENAI_API_KEY is required for semantic embeddings.");
    this.apiKey=apiKey;this.model=model;this.baseUrl=(baseUrl.endsWith("/")?baseUrl.slice(0,-1):baseUrl);this.fetch=fetchImpl;this.tracer=tracer;
  }
  async embed(text,{traceId=null,parentSpanId=null}={}) {
    const span=this.tracer?.startSpan({traceId,parentSpanId,name:"openai.embeddings",kind:3,attributes:{"server.address":new URL(this.baseUrl).host,"http.request.method":"POST","gen_ai.operation.name":"embeddings","gen_ai.request.model":this.model}});
    try {
      const traceparent=span?"00-"+span.traceId+"-"+span.spanId+"-01":childTraceparent(traceId);
      const response=await this.fetch(this.baseUrl+"/embeddings",{method:"POST",headers:{Authorization:"Bearer "+this.apiKey,"Content-Type":"application/json",...(traceparent?{traceparent}:{})},body:JSON.stringify({model:this.model,input:text})});
      if(!response.ok)throw new Error("Embedding provider returned "+response.status+": "+(await response.text()).slice(0,300));
      const body=await response.json();const vector=body.data?.[0]?.embedding;
      if(!Array.isArray(vector)||!vector.length)throw new Error("Embedding provider returned no vector.");
      span?.end({statusCode:1,attributes:{"http.response.status_code":response.status}});return vector;
    } catch(error) { span?.end({statusCode:2,statusMessage:"Provider request failed",attributes:{"error.type":"provider_error"}});throw error; }
  }
}
export class SupabaseMemoryAdapter {
  constructor({ url = process.env.SUPABASE_URL, serviceKey = process.env.SUPABASE_SERVICE_ROLE_KEY } = {}) {
    if (!url || !serviceKey) throw new Error("SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY are required.");
    this.url = url.replace(/\/$/, ""); this.key = serviceKey;
  }
  async #request(path, options = {}) {
    const response = await fetch(`${this.url}/rest/v1/${path}`, {
      ...options, headers: { apikey: this.key, Authorization: `Bearer ${this.key}`, "Content-Type": "application/json", ...(options.headers || {}) }
    });
    if (!response.ok) throw new Error(`Supabase returned ${response.status}: ${(await response.text()).slice(0,300)}`);
    return response.status === 204 ? null : response.json();
  }
  async upsert(record) {
    const row = { tenant_id:record.tenantId || "eleanor-ridge", id: record.id, brand: record.brand, title: record.title, summary: record.summary, pillar: record.pillar, tags: record.tags, source_urls: record.sourceUrls, status: record.status, published_at: record.publishedAt, embedding: record.embedding, metadata: record.metadata };
    return this.#request("content_memory?on_conflict=tenant_id,id", { method: "POST", headers: { Prefer: "resolution=merge-duplicates,return=representation" }, body: JSON.stringify(row) });
  }
  async search({ embedding, brand, tenantId = "eleanor-ridge", pillar, since, limit = 5 }) {
    return this.#request("rpc/search_content_memory_for_tenant", { method:"POST", body:JSON.stringify({ query_embedding:embedding, filter_tenant_id:tenantId, filter_brand:brand, filter_pillar:pillar ?? null, since_at:since ?? null, match_count:limit }) });
  }
}


export class OpenAICompatibleChat {
  constructor({ apiKey = process.env.OPENAI_API_KEY, model = process.env.CHAT_MODEL || "gpt-4.1-mini", baseUrl = process.env.CHAT_BASE_URL || "https://api.openai.com/v1", fetchImpl=fetch, tracer=null } = {}) {
    if (!apiKey) throw new Error("OPENAI_API_KEY is required for model reasoning.");
    this.apiKey=apiKey;this.model=model;this.baseUrl=(baseUrl.endsWith("/")?baseUrl.slice(0,-1):baseUrl);this.fetch=fetchImpl;this.tracer=tracer;
  }
  async complete({system,user,temperature=0.2,maxTokens=1200,traceId=null,parentSpanId=null}) {
    const span=this.tracer?.startSpan({traceId,parentSpanId,name:"openai.chat.completions",kind:3,attributes:{"server.address":new URL(this.baseUrl).host,"http.request.method":"POST","gen_ai.operation.name":"chat","gen_ai.request.model":this.model}});
    try {
      const traceparent=span?"00-"+span.traceId+"-"+span.spanId+"-01":childTraceparent(traceId);
      const response=await this.fetch(this.baseUrl+"/chat/completions",{method:"POST",headers:{Authorization:"Bearer "+this.apiKey,"Content-Type":"application/json",...(traceparent?{traceparent}:{})},body:JSON.stringify({model:this.model,temperature,max_tokens:maxTokens,messages:[{role:"system",content:system},{role:"user",content:user}]})});
      if(!response.ok)throw new Error("Chat provider returned "+response.status+": "+(await response.text()).slice(0,300));
      const body=await response.json();const text=body.choices?.[0]?.message?.content;
      if(typeof text!=="string"||!text.trim())throw new Error("Chat provider returned an empty completion.");
      span?.end({statusCode:1,attributes:{"http.response.status_code":response.status,"gen_ai.usage.input_tokens":body.usage?.prompt_tokens??0,"gen_ai.usage.output_tokens":body.usage?.completion_tokens??0}});
      return {text,model:body.model||this.model,usage:body.usage??null};
    } catch(error) { span?.end({statusCode:2,statusMessage:"Provider request failed",attributes:{"error.type":"provider_error"}});throw error; }
  }
}
export class SupabaseOrchestrationAdapter {
  constructor({ url = process.env.SUPABASE_URL, serviceKey = process.env.SUPABASE_SERVICE_ROLE_KEY, fetchImpl = fetch } = {}) {
    if (!url || !serviceKey) throw new Error("SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY are required.");
    this.url = url.replace(/\/$/, "");
    this.key = serviceKey;
    this.fetch = fetchImpl;
  }
  async #request(path, options = {}) {
    const response = await this.fetch(`${this.url}/rest/v1/${path}`, {
      ...options,
      headers: {
        apikey: this.key,
        Authorization: `Bearer ${this.key}`,
        "Content-Type": "application/json",
        ...(options.headers || {})
      }
    });
    if (!response.ok) throw new Error(`Supabase orchestration storage returned ${response.status}: ${(await response.text()).slice(0, 300)}`);
    return response.status === 204 ? null : response.json();
  }
  async load() {
    const rows = await this.#request("orchestration_state?id=eq.primary&select=state");
    return rows?.[0]?.state ?? null;
  }
  async save(state) {
    const rows = await this.#request("orchestration_state?on_conflict=id", {
      method: "POST",
      headers: { Prefer: "resolution=merge-duplicates,return=representation" },
      body: JSON.stringify({ id: "primary", state, updated_at: new Date().toISOString() })
    });
    return rows?.[0] ?? null;
  }
}


export class SupabaseQueueAdapter {
  constructor({ url = process.env.SUPABASE_URL, serviceKey = process.env.SUPABASE_SERVICE_ROLE_KEY, fetchImpl = fetch, tenantId = process.env.TENANT_ID || "eleanor-ridge" } = {}) {
    if (!url || !serviceKey) throw new Error("SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY are required.");
    this.url=url.replace(/\/$/,""); this.key=serviceKey; this.fetch=fetchImpl; this.tenantId=tenantId;
  }
  async #request(path,options={}) {
    const response=await this.fetch(`${this.url}/rest/v1/${path}`,{...options,headers:{apikey:this.key,Authorization:`Bearer ${this.key}`,"Content-Type":"application/json",...(options.headers||{})}});
    if(!response.ok) throw new Error(`Supabase queue storage returned ${response.status}: ${(await response.text()).slice(0,300)}`);
    return response.status===204?null:response.json();
  }
  async #rpc(name,args){return this.#request(`rpc/${name}`,{method:"POST",body:JSON.stringify(args)});}
  async deferTaskForCircuit({taskId,workerId,leaseToken,retryAfterSeconds=30,tenantId=this.tenantId}){
    const rows=await this.#rpc("defer_orchestration_task_for_circuit",{p_tenant_id:tenantId,p_task_id:taskId,p_worker_id:workerId,p_lease_token:leaseToken,p_retry_after_seconds:Math.max(1,Math.min(3600,Number(retryAfterSeconds)||30))});
    return rows?.[0]??null;
  }
  async acquireCircuitPermit({skill,workerId,failureThreshold=5,resetTimeoutMs=30000,probeLeaseSeconds=120,tenantId=this.tenantId}){
    const rows=await this.#rpc("acquire_orchestration_circuit_permit",{p_tenant_id:tenantId,p_skill:skill,p_worker_id:workerId,p_failure_threshold:failureThreshold,p_reset_timeout_ms:resetTimeoutMs,p_probe_lease_seconds:probeLeaseSeconds});
    return rows?.[0]??{allowed:false,state:"unknown",failures:0,retry_at:null,probe_token:null};
  }
  async recordCircuitSuccess({skill,probeToken=null,tenantId=this.tenantId}){
    const rows=await this.#rpc("record_orchestration_circuit_success",{p_tenant_id:tenantId,p_skill:skill,p_probe_token:probeToken});
    return rows?.[0]??null;
  }
  async recordCircuitFailure({skill,failureThreshold=5,resetTimeoutMs=30000,probeToken=null,tenantId=this.tenantId}){
    const rows=await this.#rpc("record_orchestration_circuit_failure",{p_tenant_id:tenantId,p_skill:skill,p_failure_threshold:failureThreshold,p_reset_timeout_ms:resetTimeoutMs,p_probe_token:probeToken});
    return rows?.[0]??null;
  }
  async registerAgent({id,role,skills,tenantId=this.tenantId}){
    const rows=await this.#request(`orchestration_agents?on_conflict=tenant_id,id`,{method:"POST",headers:{Prefer:"resolution=merge-duplicates,return=representation"},body:JSON.stringify({id,tenant_id:tenantId,role,skills,status:"active",updated_at:new Date().toISOString()})});
    return rows?.[0]??null;
  }
  async listAgents({tenantId=this.tenantId}={}){return this.#request(`orchestration_agents?tenant_id=eq.${encodeURIComponent(tenantId)}&select=id,tenant_id,role,skills,status,created_at,updated_at&order=created_at.asc`);}
  async enqueueTask({id,skill,input={},dependsOn=[],priority=0,idempotencyKey=null,maxAttempts=2,traceId=null,traceParentSpanId=null,tenantId=this.tenantId}){
    const rows=await this.#request(`orchestration_tasks?on_conflict=tenant_id,idempotency_key&select=*`,{method:"POST",headers:{Prefer:"resolution=ignore-duplicates,return=representation"},body:JSON.stringify({id,tenant_id:tenantId,skill,input,depends_on:dependsOn,priority,status:"queued",attempts:0,max_attempts:maxAttempts,idempotency_key:idempotencyKey,trace_id:traceId,trace_parent_span_id:traceParentSpanId})});
    if(rows?.[0])return rows[0];
    if(idempotencyKey){const existing=await this.#request(`orchestration_tasks?tenant_id=eq.${encodeURIComponent(tenantId)}&idempotency_key=eq.${encodeURIComponent(idempotencyKey)}&select=*`);if(existing?.[0])return existing[0];}
    throw new Error("Task was not inserted; verify its ID and tenant-scoped idempotency key.");
  }
  async listTasks({limit=200,tenantId=this.tenantId}={}){return this.#request(`orchestration_tasks?tenant_id=eq.${encodeURIComponent(tenantId)}&select=*&order=created_at.desc&limit=${Math.max(1,Math.min(1000,Number(limit)||200))}`);}
  async claimTask({workerId,leaseSeconds=60,tenantId=this.tenantId}){const rows=await this.#rpc("claim_orchestration_task_for_tenant",{p_tenant_id:tenantId,p_worker_id:workerId,p_lease_seconds:leaseSeconds});return rows?.[0]??null;}
  async completeTask({taskId,workerId,leaseToken,result,tenantId=this.tenantId}){const rows=await this.#rpc("complete_orchestration_task_for_tenant",{p_tenant_id:tenantId,p_task_id:taskId,p_worker_id:workerId,p_lease_token:leaseToken,p_result:result??null});return rows?.[0]??null;}
  async failTask({taskId,workerId,leaseToken,error,failureClass="execution",tenantId=this.tenantId}){const rows=await this.#rpc("fail_orchestration_task_for_tenant",{p_tenant_id:tenantId,p_task_id:taskId,p_worker_id:workerId,p_lease_token:leaseToken,p_error:String(error).slice(0,2000),p_failure_class:String(failureClass).slice(0,64)});return rows?.[0]??null;}
  async renewTask({taskId,workerId,leaseToken,leaseSeconds=60,tenantId=this.tenantId}){const rows=await this.#rpc("renew_orchestration_task_lease_for_tenant",{p_tenant_id:tenantId,p_task_id:taskId,p_worker_id:workerId,p_lease_token:leaseToken,p_lease_seconds:leaseSeconds});return rows?.[0]??null;}
  async listEvents({limit=200,tenantId=this.tenantId}={}){return this.#request(`orchestration_events?tenant_id=eq.${encodeURIComponent(tenantId)}&select=*&order=created_at.desc&limit=${Math.max(1,Math.min(1000,Number(limit)||200))}`);}
  async listDeadLetters({limit=100,offset=0,skill,failureClass,tenantId=this.tenantId}={}){const params=new URLSearchParams({tenant_id:`eq.${tenantId}`,select:"id,tenant_id,task_id,skill,attempts,max_attempts,failure_class,error,original_created_at,dead_lettered_at",order:"dead_lettered_at.desc",limit:String(Math.max(1,Math.min(500,Number(limit)||100))),offset:String(Math.max(0,Math.min(100000,Number(offset)||0)))});if(skill)params.set("skill",`eq.${skill}`);if(failureClass)params.set("failure_class",`eq.${failureClass}`);return this.#request(`orchestration_dead_letters?${params}`);}
  async getDeadLetter({id,tenantId=this.tenantId}){const rows=await this.#request(`orchestration_dead_letters?tenant_id=eq.${encodeURIComponent(tenantId)}&id=eq.${encodeURIComponent(id)}&select=*`);return rows?.[0]??null;}
  async replayDeadLetter({id,requestedBy,tenantId=this.tenantId}){const rows=await this.#rpc("replay_orchestration_dead_letter_for_tenant",{p_tenant_id:tenantId,p_dead_letter_id:Number(id),p_requested_by:requestedBy});return rows?.[0]??null;}

  async heartbeatWorker({workerId,status="online",skills=[],currentTaskId=null,lastTaskId=null,lastTaskOutcome=null,startedAt=null,metadata={},tenantId=this.tenantId}) {
    const row={tenant_id:tenantId,worker_id:workerId,status,skills,last_seen_at:new Date().toISOString(),current_task_id:currentTaskId,last_task_id:lastTaskId,last_task_outcome:lastTaskOutcome,metadata};
    if(startedAt) row.started_at=startedAt;
    const rows=await this.#request("orchestration_worker_heartbeats?on_conflict=tenant_id,worker_id",{method:"POST",headers:{Prefer:"resolution=merge-duplicates,return=representation"},body:JSON.stringify(row)});
    return rows?.[0]??null;
  }
  async listWorkerHeartbeats({tenantId=this.tenantId,limit=200}={}) {
    return this.#request(`orchestration_worker_heartbeats?tenant_id=eq.${encodeURIComponent(tenantId)}&select=tenant_id,worker_id,status,skills,last_seen_at,started_at,current_task_id,last_task_id,last_task_outcome,metadata&order=last_seen_at.desc&limit=${Math.max(1,Math.min(500,Number(limit)||200))}`);
  }
  async recordAudit(event){return this.#request("security_audit_events",{method:"POST",headers:{Prefer:"return=representation"},body:JSON.stringify({tenant_id:event.tenantId??null,action:event.action,method:event.method||"UNKNOWN",path:event.path||"/",details:{requiredScope:event.requiredScope??null}})});}
  async listAuditEvents({limit=100,tenantId}={}){const tenantFilter=tenantId?`tenant_id=eq.${encodeURIComponent(tenantId)}`:"tenant_id=is.null";return this.#request(`security_audit_events?${tenantFilter}&select=id,tenant_id,action,method,path,details,created_at&order=created_at.desc&limit=${Math.max(1,Math.min(500,Number(limit)||100))}`);}
}
