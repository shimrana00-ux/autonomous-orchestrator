import { pathToFileURL } from "node:url";

function assert(condition,message){if(!condition)throw new Error(message);}

export async function verifyProduction({baseUrl,token,fetchImpl=fetch}){
  const base=new URL(baseUrl);
  const local=["localhost","127.0.0.1","::1"].includes(base.hostname);
  assert(base.protocol==="https:"||local&&base.protocol==="http:","Production API URL must use HTTPS (HTTP is allowed only for localhost tests).");
  assert(typeof token==="string"&&token.length>=24,"Production tenant API token must be at least 24 characters.");
  const prefix=base.pathname.replace(/\/+$/,"");
  const get=async(path,authenticated=false)=>{
    const response=await fetchImpl(new URL(prefix+path,base.origin),{
      method:"GET",
      headers:authenticated?{Authorization:`Bearer ${token}`,Accept:"application/json"}:{Accept:"application/json"},
      signal:AbortSignal.timeout(15000)
    });
    if(!response.ok)throw new Error(`Production smoke check failed: GET ${path} returned HTTP ${response.status}.`);
    try{return await response.json();}catch{throw new Error(`Production smoke check failed: GET ${path} did not return JSON.`);}
  };
  const health=await get("/health");
  assert(health.ok===true,"Production health endpoint did not report ok=true.");
  assert(health.storage==="supabase-pgvector","Production API is not using persistent Supabase pgvector storage.");
  assert(health.orchestrationStorage==="supabase-normalized-lease-queue","Production API is not using the normalized Supabase queue.");
  const metrics=await get("/v1/metrics",true);
  assert(metrics.storage==="supabase-pgvector"&&metrics.orchestrationStorage==="supabase-normalized-lease-queue","Authenticated metrics report an unexpected storage mode.");
  assert(metrics.tasks&&typeof metrics.tasks.total==="number"&&metrics.agents&&typeof metrics.agents.total==="number","Authenticated metrics response is incomplete.");
  const workers=await get("/v1/ops/workers",true);
  assert(workers.summary&&typeof workers.summary.total==="number"&&typeof workers.summary.stale==="number","Authenticated worker operations response is incomplete.");
  assert(workers.summary.total>0&&workers.summary.online+workers.summary.busy>0&&workers.summary.stale===0,"No healthy registered production worker is reporting heartbeats.");
  const queue=await get("/v1/ops/queue",true);
  assert(queue.queue&&queue.throughput&&queue.recovery&&Array.isArray(queue.stalledTasks),"Authenticated queue operations response is incomplete.");
  const audit=await get("/v1/security/audit",true);
  assert(Array.isArray(audit.events),"Authenticated security audit response is incomplete.");
  return {health:"passed",metrics:"passed",workers:"passed",queue:"passed",audit:"passed"};
}

if(process.argv[1]&&import.meta.url===pathToFileURL(process.argv[1]).href){
  try{
    const result=await verifyProduction({baseUrl:process.env.PRODUCTION_API_URL,token:process.env.PRODUCTION_TENANT_API_TOKEN});
    process.stdout.write(`Production smoke checks passed: ${Object.keys(result).join(", ")}.\n`);
  }catch(error){
    process.stderr.write(`Production smoke checks failed: ${error.message}\n`);
    process.exitCode=1;
  }
}
