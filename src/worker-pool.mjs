const MIN_POOL_SIZE = 1;
const MAX_POOL_SIZE = 32;

export function buildWorkerPool({ size = 1, workerId, createWorker }) {
  const count = Number(size);
  if (!Number.isInteger(count) || count < MIN_POOL_SIZE || count > MAX_POOL_SIZE) {
    throw new RangeError(`WORKER_CONCURRENCY must be an integer from ${MIN_POOL_SIZE} to ${MAX_POOL_SIZE}.`);
  }
  if (typeof createWorker !== "function") throw new TypeError("createWorker must be a function.");
  const prefix = String(workerId || "").trim();
  if (!prefix) throw new Error("A non-empty workerId prefix is required.");
  const workers = Array.from({ length: count }, (_, index) => {
    const id = count === 1 ? prefix : `${prefix}-${String(index + 1).padStart(2, "0")}`;
    return createWorker(id);
  });
  if (workers.some(worker => !worker || typeof worker.start !== "function" || typeof worker.stop !== "function")) {
    throw new TypeError("createWorker must return workers with start() and stop() methods.");
  }
  return workers;
}
