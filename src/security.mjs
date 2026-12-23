import { createHash, timingSafeEqual } from "node:crypto";

function safeEqual(left, right) {
  const a = createHash("sha256").update(String(left)).digest();
  const b = createHash("sha256").update(String(right)).digest();
  return timingSafeEqual(a, b);
}

export function loadApiCredentials(env = process.env) {
  const credentials = [];
  if (env.TENANT_API_KEYS) {
    let parsed;
    try { parsed = JSON.parse(env.TENANT_API_KEYS); }
    catch { throw new Error("TENANT_API_KEYS must be valid JSON."); }
    if (!Array.isArray(parsed)) throw new Error("TENANT_API_KEYS must be a JSON array.");
    for (const entry of parsed) {
      if (!entry || typeof entry.token !== "string" || entry.token.length < 24 ||
          typeof entry.tenantId !== "string" || !/^[a-zA-Z0-9][a-zA-Z0-9_-]{1,79}$/.test(entry.tenantId) ||
          !Array.isArray(entry.scopes) || !entry.scopes.length ||
          entry.scopes.some(scope => typeof scope !== "string" || !/^[a-z]+:[a-z]+$|^\*$/.test(scope))) {
        throw new Error("Each tenant credential requires a 24+ character token, valid tenantId, and explicit scopes.");
      }
      credentials.push({ token:entry.token, tenantId:entry.tenantId, scopes:[...new Set(entry.scopes)] });
    }
  }
  if (env.SUPER_INTELLIGENCE_API_KEY) {
    credentials.push({ token:env.SUPER_INTELLIGENCE_API_KEY, tenantId:"eleanor-ridge", scopes:["*"] });
  }
  if (new Set(credentials.map(item=>item.token)).size !== credentials.length) throw new Error("API credential tokens must be unique.");
  return credentials;
}

export function createSecurity({ env = process.env, now = () => Date.now(), windowMs = 60_000, maxRequests = 120, auditLimit = 2000 } = {}) {
  const credentials = loadApiCredentials(env);
  const buckets = new Map();
  const audit = [];
  function authenticate(req) {
    const supplied = req.headers.authorization?.replace(/^Bearer\s+/i, "") || "";
    if (!supplied) return null;
    return credentials.find(item => safeEqual(supplied,item.token)) ?? null;
  }
  function allowRateLimit(key) {
    const current = now();
    const prior = buckets.get(key);
    if (!prior || current - prior.startedAt >= windowMs) {
      buckets.set(key,{startedAt:current,count:1});
      return {allowed:true,remaining:maxRequests-1,resetAt:current+windowMs};
    }
    prior.count += 1;
    if (buckets.size > 10000) for (const [bucketKey,bucket] of buckets) if (current-bucket.startedAt>=windowMs) buckets.delete(bucketKey);
    return {allowed:prior.count<=maxRequests,remaining:Math.max(0,maxRequests-prior.count),resetAt:prior.startedAt+windowMs};
  }
  function record(event) {
    audit.push({at:new Date(now()).toISOString(),...event});
    if (audit.length>auditLimit) audit.splice(0,audit.length-auditLimit);
  }
  return {
    authenticate,
    hasScope: (credential,scope) => Boolean(credential && (credential.scopes.includes("*") || credential.scopes.includes(scope))),
    allowRateLimit,
    record,
    auditEvents: ({limit=100,tenantId}={}) => audit.filter(item=>!tenantId||item.tenantId===tenantId).slice(-Math.max(1,Math.min(500,Number(limit)||100))).reverse(),
    credentialCount: credentials.length,
    tenantCount: new Set(credentials.map(item=>item.tenantId)).size
  };
}

export function requiredScope(method,path) {
  if (path==="/v1/security/audit") return "audit:read";
  if (path==="/v1/ops/dead-letters") return "deadletters:read";
  if (/^\/v1\/ops\/dead-letters\/\d+\/replay$/.test(path)) return "deadletters:replay";
  if (path==="/v1/ops/workers") return "workers:read";
  if (path==="/v1/ops/queue") return "metrics:read";
  if (path==="/v1/metrics" || path==="/v1/metrics/prometheus") return "metrics:read";
  if (path==="/v1/events") return "audit:read";
  if (path==="/v1/skills" || path==="/v1/agents" || path==="/v1/tasks") {
    if (method==="GET") return path==="/v1/agents"?"agents:read":path==="/v1/tasks"?"tasks:read":"agents:read";
    if (path==="/v1/agents") return "agents:write";
    if (path==="/v1/tasks") return "tasks:write";
  }
  if (path==="/v1/memories/search") return "memory:read";
  if (path==="/v1/memories") return method==="GET"?"memory:read":"memory:write";
  if (path==="/v1/queue/claim") return "workers:claim";
  if (/^\/v1\/queue\/[^/]+\/renew$/.test(path) || /^\/v1\/queue\/[^/]+\/(complete|fail)$/.test(path)) return "workers:settle";
  if (path==="/v1/tasks/run") return "workers:claim";
  return method==="GET"?"tasks:read":"tasks:write";
}
