import test from "node:test";
import assert from "node:assert/strict";
import { createSecurity, loadApiCredentials, requiredScope } from "../src/security.mjs";

const tokenA="tenant-a-token-that-is-long-enough-123";
const tokenB="tenant-b-token-that-is-long-enough-456";
const env={TENANT_API_KEYS:JSON.stringify([
 {token:tokenA,tenantId:"tenant-a",scopes:["tasks:read","metrics:read","audit:read"]},
 {token:tokenB,tenantId:"tenant-b",scopes:["tasks:read"]}
])};

function request(token){return {headers:{authorization:`Bearer ${token}`}};}

test("tenant credentials authenticate independently and enforce least-privilege scopes",()=>{
 const security=createSecurity({env});
 const a=security.authenticate(request(tokenA));
 const b=security.authenticate(request(tokenB));
 assert.equal(a.tenantId,"tenant-a");
 assert.equal(b.tenantId,"tenant-b");
 assert.equal(security.hasScope(a,"tasks:read"),true);
 assert.equal(security.hasScope(a,"tasks:write"),false);
 assert.equal(security.hasScope(b,"metrics:read"),false);
 assert.equal(security.authenticate(request("invalid-token")),null);
});

test("tenant credential configuration rejects weak, malformed, and duplicate secrets",()=>{
 assert.throws(()=>loadApiCredentials({TENANT_API_KEYS:"{"}),/valid JSON/);
 assert.throws(()=>loadApiCredentials({TENANT_API_KEYS:JSON.stringify([{token:"short",tenantId:"tenant-a",scopes:["tasks:read"]}])}),/24\+ character token/);
 assert.throws(()=>loadApiCredentials({TENANT_API_KEYS:JSON.stringify([{token:tokenA,tenantId:"tenant-a",scopes:["tasks:read"]},{token:tokenA,tenantId:"tenant-b",scopes:["tasks:read"]}])}),/unique/);
});

test("rate limits are isolated by tenant and reset at the window boundary",()=>{
 let now=1000;
 const security=createSecurity({env,maxRequests:2,windowMs:1000,now:()=>now});
 assert.equal(security.allowRateLimit("tenant-a:ip").allowed,true);
 assert.equal(security.allowRateLimit("tenant-a:ip").allowed,true);
 assert.equal(security.allowRateLimit("tenant-a:ip").allowed,false);
 assert.equal(security.allowRateLimit("tenant-b:ip").allowed,true);
 now=2000;
 assert.equal(security.allowRateLimit("tenant-a:ip").allowed,true);
});

test("audit retrieval is tenant-filtered and bounded",()=>{
 let now=1000;
 const security=createSecurity({env,now:()=>now++,auditLimit:5});
 security.record({tenantId:"tenant-a",action:"request.accepted"});
 security.record({tenantId:"tenant-b",action:"scope.denied"});
 security.record({tenantId:"tenant-a",action:"auth.denied"});
 assert.equal(security.auditEvents({tenantId:"tenant-a"}).length,2);
 assert.equal(security.auditEvents({tenantId:"tenant-b"}).length,1);
 assert.equal(security.auditEvents({tenantId:"tenant-a"})[0].action,"auth.denied");
});

test("route permissions map read, write, and worker operations to distinct scopes",()=>{
 assert.equal(requiredScope("GET","/v1/tasks"),"tasks:read");
 assert.equal(requiredScope("POST","/v1/tasks"),"tasks:write");
 assert.equal(requiredScope("POST","/v1/queue/claim"),"workers:claim");
 assert.equal(requiredScope("POST","/v1/queue/task-1/complete"),"workers:settle");
});

test("dead-letter inspection and replay require separate least-privilege scopes",()=>{
 assert.equal(requiredScope("GET","/v1/ops/dead-letters"),"deadletters:read");
 assert.equal(requiredScope("POST","/v1/ops/dead-letters/71/replay"),"deadletters:replay");
 assert.equal(requiredScope("POST","/v1/ops/dead-letters"),"deadletters:read");
});
