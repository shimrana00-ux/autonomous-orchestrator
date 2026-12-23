import { randomUUID } from "node:crypto";

export function cosineSimilarity(a, b) {
  if (!Array.isArray(a) || !Array.isArray(b) || a.length === 0 || a.length !== b.length) {
    throw new TypeError("Vectors must be non-empty arrays of equal length.");
  }
  let dot = 0, aa = 0, bb = 0;
  for (let i = 0; i < a.length; i++) {
    const x = Number(a[i]), y = Number(b[i]);
    if (!Number.isFinite(x) || !Number.isFinite(y)) throw new TypeError("Vector values must be finite numbers.");
    dot += x * y; aa += x * x; bb += y * y;
  }
  if (aa === 0 || bb === 0) return 0;
  return dot / (Math.sqrt(aa) * Math.sqrt(bb));
}

export function similarityDecision(score, { reject = 0.88, review = 0.82 } = {}) {
  if (!Number.isFinite(score) || score < -1 || score > 1) throw new RangeError("Similarity must be between -1 and 1.");
  if (score >= reject) return "reject";
  if (score >= review) return "review";
  return "keep";
}

export function normalizeMemory(input) {
  if (!input || typeof input !== "object") throw new TypeError("Memory record is required.");
  const title = String(input.title ?? "").trim();
  const brand = String(input.brand ?? "").trim();
  if (!title || !brand) throw new TypeError("Memory title and brand are required.");
  const vector = input.embedding ?? null;
  if (vector !== null && (!Array.isArray(vector) || vector.length === 0 || vector.some(v => !Number.isFinite(Number(v))))) {
    throw new TypeError("Embedding must be a non-empty array of finite numbers.");
  }
  const status = input.status ?? "draft";
  if (!["draft", "production_accepted", "published", "archived"].includes(status)) {
    throw new TypeError("Memory status must be draft, production_accepted, published, or archived.");
  }
  const sourceUrls = input.sourceUrls ?? [];
  if (!Array.isArray(sourceUrls) || sourceUrls.length > 50 || sourceUrls.some(value => {
    if (typeof value !== "string") return true;
    try { return !["http:", "https:"].includes(new URL(value).protocol); } catch { return true; }
  })) throw new TypeError("sourceUrls must contain at most 50 valid HTTP(S) URLs.");
  const publishedAt = input.publishedAt ?? null;
  if (publishedAt !== null && (!Number.isFinite(Date.parse(publishedAt)))) throw new TypeError("publishedAt must be a valid date.");
  return {
    id: input.id ?? randomUUID(), brand, title,
    summary: String(input.summary ?? ""),
    pillar: input.pillar ?? null,
    tags: Array.isArray(input.tags) ? input.tags.map(String).slice(0, 100) : [],
    sourceUrls,
    status,
    publishedAt,
    embedding: vector,
    metadata: input.metadata && typeof input.metadata === "object" ? input.metadata : {},
    createdAt: input.createdAt ?? new Date().toISOString()
  };
}

export class InMemoryMemoryStore {
  #records = new Map();
  async upsert(input) {
    const record = normalizeMemory(input);
    this.#records.set(record.id, record);
    return structuredClone(record);
  }
  async get(id) {
    const value = this.#records.get(id);
    return value ? structuredClone(value) : null;
  }
  async search({ embedding, brand, pillar, status = "published", since, limit = 5 }) {
    if (!Array.isArray(embedding)) throw new TypeError("Query embedding is required.");
    const cutoff = since ? new Date(since).getTime() : -Infinity;
    return [...this.#records.values()]
      .filter(r => r.embedding && r.brand === brand && (!pillar || r.pillar === pillar) &&
        (!status || r.status === status) && (!r.publishedAt || new Date(r.publishedAt).getTime() >= cutoff))
      .map(r => ({ ...structuredClone(r), similarity: cosineSimilarity(embedding, r.embedding) }))
      .sort((a,b) => b.similarity - a.similarity)
      .slice(0, Math.max(1, Math.min(50, Number(limit) || 5)));
  }
  async list({ brand, limit = 100 } = {}) {
    return [...this.#records.values()].filter(r => !brand || r.brand === brand)
      .slice(-Math.max(1, Math.min(500, Number(limit) || 100))).map(value => structuredClone(value));
  }
}

export class SkillRegistry {
  #skills = new Map();
  register(name, { handler, description = "", tags = [], providerKey = null }) {
    if (!name || typeof handler !== "function") throw new TypeError("Skill name and handler are required.");
    if (this.#skills.has(name)) throw new Error(`Skill already registered: ${name}`);
    this.#skills.set(name, { handler, description, tags, providerKey });
  }
  get(name) { return this.#skills.get(name) ?? null; }
  list() { return [...this.#skills.entries()].map(([name, s]) => ({ name, description: s.description, tags: s.tags, providerKey: s.providerKey })); }
}

export class AgentOrchestrator {
  #agents = new Map();
  #tasks = new Map();
  #events = [];
  constructor({ registry = new SkillRegistry(), maxConcurrency = 3, maxAttempts = 2, onStateChange = null } = {}) {
    this.registry = registry;
    this.onStateChange = typeof onStateChange === "function" ? onStateChange : null;
    this.maxConcurrency = Math.max(1, Math.min(20, maxConcurrency));
    this.maxAttempts = Math.max(1, Math.min(5, maxAttempts));
  }
  registerAgent({ id, role, skills = [] }) {
    if (!id || !role) throw new TypeError("Agent id and role are required.");
    if (this.#agents.has(id)) throw new Error(`Agent already exists: ${id}`);
    this.#agents.set(id, { id, role, skills: new Set(skills), active: false });
    this.#event("agent.registered", { id, role, skills });
  }
  enqueue({ id = randomUUID(), skill, input = {}, dependsOn = [], priority = 0, traceId = null, traceParentSpanId = null }) {
    if (!skill || !this.registry.get(skill)) throw new Error(`Unknown skill: ${skill}`);
    if (this.#tasks.has(id)) throw new Error(`Duplicate task id: ${id}`);
    if (!Array.isArray(dependsOn) || dependsOn.includes(id)) throw new Error("Invalid task dependencies.");
    const task = { id, skill, input, dependsOn, priority: Number(priority) || 0, traceId, traceParentSpanId, status: "queued", attempts: 0, result: null, error: null, createdAt: new Date().toISOString() };
    this.#tasks.set(id, task);
    this.#event("task.queued", { id, skill, dependsOn });
    return structuredClone(task);
  }
  #event(type, data) { this.#events.push({ id: randomUUID(), type, data, at: new Date().toISOString() }); }
  async #notifyStateChange() { if (this.onStateChange) await this.onStateChange(this.exportState()); }
  events(limit = 100) { return structuredClone(this.#events.slice(-Math.max(1, Math.min(1000, limit)))); }
  tasks() { return [...this.#tasks.values()].map(value => structuredClone(value)); }
  agents() { return [...this.#agents.values()].map(a => ({ id: a.id, role: a.role, skills: [...a.skills], active: a.active })); }
  exportState() {
    return {
      version: 1,
      savedAt: new Date().toISOString(),
      agents: this.agents(),
      tasks: this.tasks(),
      events: this.events(1000)
    };
  }
  restoreState(snapshot) {
    if (!snapshot || snapshot.version !== 1 || !Array.isArray(snapshot.agents) ||
        !Array.isArray(snapshot.tasks) || !Array.isArray(snapshot.events)) {
      throw new TypeError("Invalid orchestration state snapshot.");
    }
    const agents = new Map();
    for (const agent of snapshot.agents) {
      if (!agent || typeof agent.id !== "string" || typeof agent.role !== "string" ||
          !Array.isArray(agent.skills) || agents.has(agent.id) ||
          agent.skills.some(skill => typeof skill !== "string" || !this.registry.get(skill))) {
        throw new TypeError("Invalid agent in orchestration state snapshot.");
      }
      agents.set(agent.id, { id: agent.id, role: agent.role, skills: new Set(agent.skills), active: false });
    }
    const tasks = new Map();
    for (const source of snapshot.tasks) {
      if (!source || typeof source.id !== "string" || typeof source.skill !== "string" ||
          !this.registry.get(source.skill) || !["queued", "running", "completed", "failed", "blocked"].includes(source.status) ||
          !Array.isArray(source.dependsOn) || tasks.has(source.id)) {
        throw new TypeError("Invalid task in orchestration state snapshot.");
      }
      const task = structuredClone(source);
      if (task.status === "running") {
        task.status = task.attempts < this.maxAttempts ? "queued" : "failed";
        task.error = "Execution was interrupted by a process restart.";
      }
      tasks.set(task.id, task);
    }
    const events = snapshot.events.slice(-1000);
    if (events.some(event => !event || typeof event.type !== "string" || typeof event.at !== "string")) {
      throw new TypeError("Invalid event in orchestration state snapshot.");
    }
    this.#agents = agents;
    this.#tasks = tasks;
    this.#events = structuredClone(events);
    this.#event("orchestration.restored", { agents: agents.size, tasks: tasks.size });
    return this.exportState();
  }
  #dependencyState(task) {
    const deps = task.dependsOn.map(id => this.#tasks.get(id));
    if (deps.some(d => !d)) return "missing";
    if (deps.some(d => d.status === "failed" || d.status === "blocked")) return "failed";
    return deps.every(d => d.status === "completed") ? "ready" : "waiting";
  }
  async run() {
    const results = [];
    let active = 0;
    while (true) {
      let blockedChanged = false;
      for (const task of this.#tasks.values()) {
        if (task.status !== "queued") continue;
        const dep = this.#dependencyState(task);
        if (dep === "missing" || dep === "failed") {
          task.status = "blocked"; task.error = dep === "missing" ? "Dependency does not exist." : "A dependency failed.";
          this.#event("task.blocked", { id: task.id, reason: task.error });
          blockedChanged = true;
        }
      }
      if (blockedChanged) await this.#notifyStateChange();
      const pending = [...this.#tasks.values()].filter(t => t.status === "queued");
      if (pending.length === 0 && active === 0) break;
      const ready = pending.filter(t => this.#dependencyState(t) === "ready")
        .sort((a,b) => b.priority - a.priority || a.createdAt.localeCompare(b.createdAt));
      const launches = [];
      while (active < this.maxConcurrency && ready.length) {
        const task = ready.shift();
        const agent = [...this.#agents.values()].find(a => !a.active && a.skills.has(task.skill));
        if (!agent) continue;
        agent.active = true; active++; task.status = "running"; task.attempts++;
        this.#event("task.started", { id: task.id, traceId:task.traceId, agentId: agent.id, attempt: task.attempts });
        launches.push((async () => {
          try {
            await this.#notifyStateChange();
            const skill = this.registry.get(task.skill);
            task.result = await skill.handler(structuredClone(task.input), { taskId: task.id, traceId:task.traceId, parentSpanId:task.traceParentSpanId, agent: { id: agent.id, role: agent.role } });
            task.status = "completed"; task.error = null;
            this.#event("task.completed", { id: task.id, traceId:task.traceId, agentId: agent.id });
          } catch (error) {
            task.error = error instanceof Error ? error.message : String(error);
            task.status = task.attempts < this.maxAttempts ? "queued" : "failed";
            this.#event("task.failed", { id: task.id, traceId:task.traceId, agentId: agent.id, attempt: task.attempts, error: task.error, willRetry: task.status === "queued" });
          } finally { agent.active = false; active--; }
          await this.#notifyStateChange();
          results.push(structuredClone(task));
        })());
      }
      if (launches.length) { await Promise.all(launches); continue; }
      if (active > 0) continue;
      // Queued work with no capable agent or unresolved cycle must not spin forever.
      let newlyBlocked = false;
      for (const task of this.#tasks.values()) if (task.status === "queued") {
        task.status = "blocked";
        task.error = this.#dependencyState(task) === "ready" ? "No idle agent has the required skill." : "Dependency cycle or unresolved dependency.";
        this.#event("task.blocked", { id: task.id, reason: task.error });
        newlyBlocked = true;
      }
      if (newlyBlocked) await this.#notifyStateChange();
      break;
    }
    return { results, tasks: this.tasks(), events: this.events(100) };
  }
}
