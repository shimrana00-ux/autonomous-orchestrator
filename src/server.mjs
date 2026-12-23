import { createServer } from "node:http";
import { randomUUID, timingSafeEqual } from "node:crypto";
import { InMemoryMemoryStore, normalizeMemory, similarityDecision } from "./core.mjs";
import { OpenAICompatibleEmbeddings, SupabaseMemoryAdapter } from "./adapters.mjs";

const port = Number(process.env.PORT || 8787);
const apiKey = process.env.SUPER_INTELLIGENCE_API_KEY;
const useSupabase = Boolean(process.env.SUPABASE_URL && process.env.SUPABASE_SERVICE_ROLE_KEY);
const store = useSupabase ? new SupabaseMemoryAdapter() : new InMemoryMemoryStore();
const embeddings = process.env.OPENAI_API_KEY ? new OpenAICompatibleEmbeddings() : null;

function authorized(req) {
  if (!apiKey) return process.env.NODE_ENV !== "production";
  const supplied = req.headers.authorization?.replace(/^Bearer\s+/i, "") || "";
  const a = Buffer.from(supplied), b = Buffer.from(apiKey);
  return a.length === b.length && timingSafeEqual(a, b);
}
function send(res, status, body) {
  res.writeHead(status, { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" });
  res.end(JSON.stringify(body));
}
async function body(req) {
  let raw = "";
  for await (const chunk of req) {
    raw += chunk;
    if (raw.length > 1_000_000) throw new Error("Request body exceeds 1 MB.");
  }
  return raw ? JSON.parse(raw) : {};
}
const server = createServer(async (req, res) => {
  const url = new URL(req.url, `http://${req.headers.host || "localhost"}`);
  if (req.method === "GET" && url.pathname === "/health") {
    return send(res, 200, { ok: true, service: "Eleanor Ridge Super Intelligence", storage: useSupabase ? "supabase-pgvector" : "ephemeral-memory", embeddings: Boolean(embeddings) });
  }
  if (!authorized(req)) return send(res, 401, { error: "Unauthorized. Configure SUPER_INTELLIGENCE_API_KEY and send a bearer token." });
  try {
    if (req.method === "POST" && url.pathname === "/v1/memories") {
      const input = await body(req);
      const record = normalizeMemory({ ...input, id: input.id || randomUUID() });
      if (!record.embedding && embeddings) record.embedding = await embeddings.embed([record.title, record.summary, record.tags.join(" ")].join("\n"));
      if (!record.embedding) return send(res, 503, { error: "No embedding supplied and no embedding provider configured." });
      const saved = await store.upsert(record);
      return send(res, 201, { memory: saved });
    }
    if (req.method === "POST" && url.pathname === "/v1/memories/search") {
      const input = await body(req);
      const query = String(input.query || "").trim();
      if (!query || !input.brand) return send(res, 400, { error: "query and brand are required." });
      if (!embeddings) return send(res, 503, { error: "Configure OPENAI_API_KEY to generate query embeddings." });
      const vector = await embeddings.embed(query);
      const matches = await store.search({ embedding: vector, brand: input.brand, pillar: input.pillar, since: input.since, limit: input.limit });
      return send(res, 200, { matches: matches.map(m => ({ ...m, decision: similarityDecision(Number(m.similarity)) })) });
    }
    return send(res, 404, { error: "Route not found." });
  } catch (error) {
    return send(res, 400, { error: error instanceof Error ? error.message : String(error) });
  }
});
server.listen(port, () => process.stdout.write(`Super Intelligence listening on :${port}\n`));
