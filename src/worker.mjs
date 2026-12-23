import { randomUUID } from "node:crypto";

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

export class WorkerRuntime {
  constructor({ queue, registry, workerId = `worker-${randomUUID()}`, tenantId = process.env.TENANT_ID || "eleanor-ridge", leaseSeconds = 60, pollIntervalMs = 1500, logger = console, clock = () => Date.now() }) {
    if (!queue || !registry) throw new Error("queue and registry are required.");
    this.queue = queue;
    this.registry = registry;
    this.workerId = workerId;
    this.tenantId = tenantId;
    this.leaseSeconds = Math.max(15, Math.min(900, leaseSeconds));
    this.pollIntervalMs = Math.max(100, pollIntervalMs);
    this.logger = logger;
    this.clock = clock;
    this.stopping = false;
    this.running = false;
    this.currentTask = null;
  }

  async register() {
    const skills = this.registry.list().map(skill => skill.name);
    if (!skills.length) throw new Error("A worker must register at least one executable skill.");
    return this.queue.registerAgent({ id: this.workerId, role: "autonomous-worker", skills, tenantId:this.tenantId });
  }

  async runOnce() {
    const task = await this.queue.claimTask({ workerId: this.workerId, leaseSeconds: this.leaseSeconds, tenantId:this.tenantId });
    if (!task) return { claimed: false };
    const leaseToken = task.lease_token;
    if (!leaseToken) throw new Error("Claimed task did not include a lease token.");
    this.currentTask = { id: task.id, leaseToken };
    const skill = this.registry.get(task.skill);
    if (!skill) {
      const settled = await this.queue.failTask({
        taskId: task.id, workerId: this.workerId, leaseToken, tenantId:this.tenantId,
        error: `Worker does not have registered skill: ${task.skill}`
      });
      this.currentTask = null;
      return { claimed: true, settled: Boolean(settled), taskId: task.id, outcome: "unsupported-skill" };
    }

    let leaseLost = false;
    let heartbeatBusy = false;
    const heartbeatMs = Math.max(5000, Math.floor(this.leaseSeconds * 1000 / 3));
    const heartbeat = async () => {
      if (heartbeatBusy || leaseLost) return;
      heartbeatBusy = true;
      try {
        const renewed = await this.queue.renewTask({
          taskId: task.id, workerId: this.workerId, leaseToken, leaseSeconds: this.leaseSeconds, tenantId:this.tenantId
        });
        if (!renewed) leaseLost = true;
      } catch (error) {
        leaseLost = true;
        this.logger.error?.("Worker lease renewal failed", { taskId: task.id, error: error.message });
      } finally {
        heartbeatBusy = false;
      }
    };
    const heartbeatTimer = setInterval(heartbeat, heartbeatMs);
    heartbeatTimer.unref?.();

    try {
      const result = await skill.handler(task.input ?? {});
      if (leaseLost) return { claimed: true, settled: false, taskId: task.id, outcome: "lease-lost" };
      const settled = await this.queue.completeTask({
        taskId: task.id, workerId: this.workerId, leaseToken, tenantId:this.tenantId, result
      });
      return { claimed: true, settled: Boolean(settled), taskId: task.id, outcome: settled ? "completed" : "lease-lost" };
    } catch (error) {
      if (leaseLost) return { claimed: true, settled: false, taskId: task.id, outcome: "lease-lost" };
      const settled = await this.queue.failTask({
        taskId: task.id, workerId: this.workerId, leaseToken, tenantId:this.tenantId,
        error: error instanceof Error ? error.message : String(error)
      });
      return { claimed: true, settled: Boolean(settled), taskId: task.id, outcome: settled ? "failed" : "lease-lost" };
    } finally {
      clearInterval(heartbeatTimer);
      this.currentTask = null;
    }
  }

  async start() {
    if (this.running) return;
    this.stopping = false;
    this.running = true;
    try {
      await this.register();
      this.logger.info?.("Worker registered", { workerId: this.workerId, skills: this.registry.list().map(s => s.name) });
      while (!this.stopping) {
        try {
          const result = await this.runOnce();
          if (!result.claimed) await sleep(this.pollIntervalMs);
          else this.logger.info?.("Worker task outcome", result);
        } catch (error) {
          this.logger.error?.("Worker loop error", { workerId: this.workerId, error: error.message });
          await sleep(this.pollIntervalMs);
        }
      }
    } finally {
      this.running = false;
    }
  }

  stop() {
    this.stopping = true;
  }
}
