const MIN_WORKERS = 1;
const MAX_WORKERS = 32;

export class DynamicWorkerPool {
  constructor({ size = 1, maxSize = 8, workerId, createWorker }) {
    this.maxSize = Number(maxSize);
    if (!Number.isInteger(this.maxSize) || this.maxSize < MIN_WORKERS || this.maxSize > MAX_WORKERS) {
      throw new RangeError(`maxSize must be an integer from ${MIN_WORKERS} to ${MAX_WORKERS}.`);
    }
    if (typeof createWorker !== "function") throw new TypeError("createWorker must be a function.");
    this.prefix = String(workerId || "").trim();
    if (!this.prefix) throw new Error("A non-empty workerId prefix is required.");
    this.createWorker = createWorker;
    this.workers = new Map();
    this.nextId = 0;
    this.scaleTo(size);
  }

  get size() { return this.workers.size; }

  scaleTo(target) {
    const desired = Number(target);
    if (!Number.isInteger(desired) || desired < MIN_WORKERS || desired > this.maxSize) {
      throw new RangeError(`target must be an integer from ${MIN_WORKERS} to ${this.maxSize}.`);
    }
    while (this.workers.size < desired) {
      const id = `${this.prefix}-${String(++this.nextId).padStart(2, "0")}`;
      const worker = this.createWorker(id);
      if (!worker || typeof worker.start !== "function" || typeof worker.stop !== "function") {
        throw new TypeError("createWorker must return workers with start() and stop() methods.");
      }
      const entry = { worker, promise: null };
      this.workers.set(id, entry);
      entry.promise = Promise.resolve().then(() => worker.start()).finally(() => {
        if (this.workers.get(id) === entry) this.workers.delete(id);
      });
      entry.promise.catch(() => {});
    }
    if (this.workers.size > desired) {
      const excess = this.workers.size - desired;
      const candidates = [...this.workers.entries()].reverse().slice(0, excess);
      for (const [, entry] of candidates) entry.worker.stop();
    }
    return { desired, current: this.workers.size };
  }

  async stopAll() {
    const entries = [...this.workers.values()];
    for (const { worker } of entries) worker.stop();
    await Promise.allSettled(entries.map(entry => entry.promise));
  }
}

export class WorkerAutoscaler {
  constructor({
    minWorkers = 1,
    maxWorkers = 8,
    scaleUpQueuePerWorker = 2,
    scaleUpAgeSeconds = 30,
    idleObservationsToScaleDown = 3,
    cooldownMs = 60000,
    clock = () => Date.now()
  } = {}) {
    if (!Number.isInteger(minWorkers) || !Number.isInteger(maxWorkers) ||
        minWorkers < MIN_WORKERS || maxWorkers < minWorkers || maxWorkers > MAX_WORKERS) {
      throw new RangeError("Worker autoscaler bounds must be integers with 1 <= minWorkers <= maxWorkers <= 32.");
    }
    if (!Number.isFinite(scaleUpQueuePerWorker) || scaleUpQueuePerWorker < 1 ||
        !Number.isFinite(scaleUpAgeSeconds) || scaleUpAgeSeconds < 0 ||
        !Number.isInteger(idleObservationsToScaleDown) || idleObservationsToScaleDown < 1 ||
        !Number.isFinite(cooldownMs) || cooldownMs < 0) {
      throw new RangeError("Invalid worker autoscaler thresholds.");
    }
    this.minWorkers = minWorkers;
    this.maxWorkers = maxWorkers;
    this.scaleUpQueuePerWorker = scaleUpQueuePerWorker;
    this.scaleUpAgeSeconds = scaleUpAgeSeconds;
    this.idleObservationsToScaleDown = idleObservationsToScaleDown;
    this.cooldownMs = cooldownMs;
    this.clock = clock;
    this.overloadObservations = 0;
    this.idleObservations = 0;
    this.lastScaleAt = Number.NEGATIVE_INFINITY;
  }

  observe({ queuedTasks, oldestQueuedAgeSeconds = 0, currentWorkers }) {
    if (!Number.isFinite(queuedTasks) || queuedTasks < 0 ||
        !Number.isFinite(oldestQueuedAgeSeconds) || oldestQueuedAgeSeconds < 0 ||
        !Number.isInteger(currentWorkers) || currentWorkers < this.minWorkers || currentWorkers > this.maxWorkers) {
      throw new TypeError("Queue depth, queue age, or current worker count is invalid.");
    }
    const overloaded = queuedTasks >= currentWorkers * this.scaleUpQueuePerWorker ||
      (queuedTasks > 0 && oldestQueuedAgeSeconds >= this.scaleUpAgeSeconds);
    this.overloadObservations = overloaded ? this.overloadObservations + 1 : 0;
    this.idleObservations = queuedTasks === 0 ? this.idleObservations + 1 : 0;
    const now = this.clock();
    const coolingDown = now - this.lastScaleAt < this.cooldownMs;
    let targetWorkers = currentWorkers;
    let reason = "capacity-stable";

    if (!coolingDown && overloaded && this.overloadObservations >= 2 && currentWorkers < this.maxWorkers) {
      targetWorkers = currentWorkers + 1;
      reason = "sustained-queue-pressure";
    } else if (!coolingDown && this.idleObservations >= this.idleObservationsToScaleDown &&
      currentWorkers > this.minWorkers) {
      targetWorkers = currentWorkers - 1;
      reason = "sustained-idle-capacity";
    }

    if (targetWorkers !== currentWorkers) {
      this.lastScaleAt = now;
      this.overloadObservations = 0;
      this.idleObservations = 0;
    }
    return { currentWorkers, targetWorkers, changed: targetWorkers !== currentWorkers, reason, coolingDown };
  }
}
