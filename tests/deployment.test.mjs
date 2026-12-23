import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { execFileSync } from "node:child_process";
import { verifyProduction } from "../scripts/production-smoke.mjs";

test("Supabase release bundle mirrors all ten ordered root migrations",async()=>{
 const dir=await mkdtemp(join(tmpdir(),"er-migrations-"));
 try{
  execFileSync("bash",["scripts/prepare-supabase-migrations.sh",dir],{stdio:"pipe"});
  const files=(await readdir(dir)).sort();
  assert.deepEqual(files,[
   "20261222000100_001_pgvector.sql",
   "20261222000200_002_orchestration_state.sql",
   "20261222000300_003_normalized_queue.sql",
   "20261222000400_004_tenant_security.sql",
   "20261223000100_005_worker_observability.sql",
   "20261223000200_006_self_healing_queue.sql",
   "20261223000300_007_dead_letter_replay.sql",
   "20261223000400_008_distributed_circuit_breakers.sql",
   "20261223000500_009_distributed_trace_context.sql",\n   "20261223000600_010_trace_parent_span.sql"
  ]);
  const sources=["001_pgvector.sql","002_orchestration_state.sql","003_normalized_queue.sql","004_tenant_security.sql","005_worker_observability.sql","006_self_healing_queue.sql","007_dead_letter_replay.sql","008_distributed_circuit_breakers.sql","009_distributed_trace_context.sql","010_trace_parent_span.sql"];
  for(let i=0;i<files.length;i++){
   assert.equal(await readFile(join(dir,files[i]),"utf8"),await readFile(join("migrations",sources[i]),"utf8"));
  }
 }finally{await rm(dir,{recursive:true,force:true});}
});

test("production smoke verifies persistent health, authenticated metrics, and audit access",async()=>{
 const calls=[];
 const fetchImpl=async(url,options)=>{
  calls.push({url:String(url),options});
  if(String(url).endsWith("/health"))return Response.json({ok:true,storage:"supabase-pgvector",orchestrationStorage:"supabase-normalized-lease-queue"});
  if(String(url).endsWith("/v1/metrics"))return Response.json({storage:"supabase-pgvector",orchestrationStorage:"supabase-normalized-lease-queue",tasks:{total:2},agents:{total:1}});
  if(String(url).endsWith("/v1/ops/workers"))return Response.json({summary:{total:1,online:1,busy:0,stale:0},workers:[]});
  if(String(url).endsWith("/v1/ops/queue"))return Response.json({queue:{total:2},throughput:{completedLastHour:1},recovery:{expiredLeases:0},stalledTasks:[]});
  if(String(url).endsWith("/v1/security/audit"))return Response.json({events:[]});
  return new Response("not found",{status:404});
 };
 const result=await verifyProduction({baseUrl:"https://api.example.com/",token:"production-smoke-token-at-least-24-chars",fetchImpl});
 assert.deepEqual(result,{health:"passed",metrics:"passed",workers:"passed",queue:"passed",audit:"passed"});
 assert.equal(calls.length,5);
 assert.equal(calls[0].options.headers.Authorization,undefined);
 assert.equal(calls[1].options.headers.Authorization,"Bearer production-smoke-token-at-least-24-chars");
 assert.equal(calls[2].options.headers.Authorization,"Bearer production-smoke-token-at-least-24-chars");
});

test("production smoke rejects non-HTTPS public endpoints and non-persistent health",async()=>{
 await assert.rejects(()=>verifyProduction({baseUrl:"http://api.example.com",token:"production-smoke-token-at-least-24-chars",fetchImpl:async()=>{throw new Error("must not call");}}),/HTTPS/);
 await assert.rejects(()=>verifyProduction({baseUrl:"https://api.example.com",token:"production-smoke-token-at-least-24-chars",fetchImpl:async()=>Response.json({ok:true,storage:"ephemeral-memory",orchestrationStorage:"ephemeral-memory"})}),/persistent Supabase/);
});

test("Supabase migration bundler refuses unexpected SQL files",async()=>{
 const dir=await mkdtemp(join(tmpdir(),"er-migrations-"));
 try{
  await import("node:fs/promises").then(fs=>fs.writeFile(join(dir,"manual.sql"),"select 1;"));
  assert.throws(()=>execFileSync("bash",["scripts/prepare-supabase-migrations.sh",dir],{stdio:"pipe"}));
 }finally{await rm(dir,{recursive:true,force:true});}
});

test("production smoke rejects missing or stale worker heartbeats",async()=>{
 const fetchImpl=async url=>{
  if(String(url).endsWith("/health"))return Response.json({ok:true,storage:"supabase-pgvector",orchestrationStorage:"supabase-normalized-lease-queue"});
  if(String(url).endsWith("/v1/metrics"))return Response.json({storage:"supabase-pgvector",orchestrationStorage:"supabase-normalized-lease-queue",tasks:{total:0},agents:{total:0}});
  if(String(url).endsWith("/v1/ops/workers"))return Response.json({summary:{total:1,online:0,busy:0,stale:1},workers:[]});
  return Response.json({events:[]});
 };
 await assert.rejects(()=>verifyProduction({baseUrl:"https://api.example.com",token:"production-smoke-token-at-least-24-chars",fetchImpl}),/healthy registered production worker/);
});
