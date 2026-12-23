export class OpenAICompatibleEmbeddings {
  constructor({ apiKey = process.env.OPENAI_API_KEY, model = process.env.EMBEDDING_MODEL || "text-embedding-3-small", baseUrl = process.env.EMBEDDING_BASE_URL || "https://api.openai.com/v1" } = {}) {
    if (!apiKey) throw new Error("OPENAI_API_KEY is required for semantic embeddings.");
    this.apiKey = apiKey; this.model = model; this.baseUrl = baseUrl.replace(/\/$/, "");
  }
  async embed(text) {
    const response = await fetch(`${this.baseUrl}/embeddings`, {
      method: "POST", headers: { Authorization: `Bearer ${this.apiKey}`, "Content-Type": "application/json" },
      body: JSON.stringify({ model: this.model, input: text })
    });
    if (!response.ok) throw new Error(`Embedding provider returned ${response.status}: ${(await response.text()).slice(0,300)}`);
    const body = await response.json();
    const vector = body.data?.[0]?.embedding;
    if (!Array.isArray(vector) || !vector.length) throw new Error("Embedding provider returned no vector.");
    return vector;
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
    const row = { id: record.id, brand: record.brand, title: record.title, summary: record.summary, pillar: record.pillar, tags: record.tags, source_urls: record.sourceUrls, status: record.status, published_at: record.publishedAt, embedding: record.embedding, metadata: record.metadata };
    return this.#request("content_memory?on_conflict=id", { method: "POST", headers: { Prefer: "resolution=merge-duplicates,return=representation" }, body: JSON.stringify(row) });
  }
  async search({ embedding, brand, pillar, since, limit = 5 }) {
    return this.#request("rpc/search_content_memory", { method: "POST", body: JSON.stringify({ query_embedding: embedding, filter_brand: brand, filter_pillar: pillar ?? null, since_at: since ?? null, match_count: limit }) });
  }
}


export class OpenAICompatibleChat {
  constructor({ apiKey = process.env.OPENAI_API_KEY, model = process.env.CHAT_MODEL || "gpt-4.1-mini", baseUrl = process.env.CHAT_BASE_URL || "https://api.openai.com/v1" } = {}) {
    if (!apiKey) throw new Error("OPENAI_API_KEY is required for model reasoning.");
    this.apiKey = apiKey; this.model = model; this.baseUrl = baseUrl.replace(/\/$/, "");
  }
  async complete({ system, user, temperature = 0.2, maxTokens = 1200 }) {
    const response = await fetch(`${this.baseUrl}/chat/completions`, {
      method: "POST",
      headers: { Authorization: `Bearer ${this.apiKey}`, "Content-Type": "application/json" },
      body: JSON.stringify({
        model: this.model,
        temperature,
        max_tokens: maxTokens,
        messages: [
          { role: "system", content: system },
          { role: "user", content: user }
        ]
      })
    });
    if (!response.ok) throw new Error(`Chat provider returned ${response.status}: ${(await response.text()).slice(0,300)}`);
    const body = await response.json();
    const text = body.choices?.[0]?.message?.content;
    if (typeof text !== "string" || !text.trim()) throw new Error("Chat provider returned an empty completion.");
    return { text, model: body.model || this.model, usage: body.usage ?? null };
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
