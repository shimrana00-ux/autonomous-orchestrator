import test from "node:test";
import assert from "node:assert/strict";
import { DynamicWorkerPool, WorkerAutoscaler } from "../src/worker-autoscaler.mjs";

test("autoscaler adds one slot only after sustained queue pressure", () => {
  let now = 100000;
  const autoscaler = new WorkerAutoscaler({ maxWorkers: 4, cooldownMs: 1000, clock: () => now });
  const first = autoscaler.observe({ queuedTasks: 8, oldestQueuedAgeSeconds: 0, currentWorkers: 2 });
  assert.equal(first.changed, false);
  const second = autoscaler.observe({ queuedTasks: 8, oldestQueuedAgeSeconds: 0, currentWorkers: 2 });
  assert.equal(second.targetWorkers, 3);
  assert.equal(second.reason, "sustained-queue-pressure");
  now += 500;
  assert.equal(autoscaler.observe({ queuedTasks: 20, currentWorkers: 3 }).changed, false);
  now += 600;
  assert.equal(autoscaler.observe({ queuedTasks: 20, currentWorkers: 3 }).targetWorkers, 4);
});

test("autoscaler requires consecutive idle observations and respects minimum", () => {
  const autoscaler = new WorkerAutoscaler({ minWorkers: 1, maxWorkers: 3, idleObservationsToScaleDown: 2, cooldownMs: 0 });
  assert.equal(autoscaler.observe({ queuedTasks: 0, currentWorkers: 3 }).changed, false);
  assert.equal(autoscaler.observe({ queuedTasks: 0, currentWorkers: 3 }).targetWorkers, 2);
  autoscaler.observe({ queuedTasks: 0, currentWorkers: 2 });
  assert.equal(autoscaler.observe({ queuedTasks: 0, currentWorkers: 2 }).targetWorkers, 1);
  assert.equal(autoscaler.observe({ queuedTasks: 0, currentWorkers: 1 }).targetWorkers, 1);
});

test("queue age can trigger scale-up and queue recovery resets overload streak", () => {
  const autoscaler = new WorkerAutoscaler({ maxWorkers: 3, scaleUpAgeSeconds: 20, cooldownMs: 0 });
  autoscaler.observe({ queuedTasks: 1, oldestQueuedAgeSeconds: 25, currentWorkers: 1 });
  const scaled = autoscaler.observe({ queuedTasks: 1, oldestQueuedAgeSeconds: 25, currentWorkers: 1 });
  assert.equal(scaled.targetWorkers, 2);
  autoscaler.observe({ queuedTasks: 0, currentWorkers: 2 });
  assert.equal(autoscaler.observe({ queuedTasks: 0, currentWorkers: 2 }).changed, false);
});

test("autoscaler validates bounds and measurements", () => {
  assert.throws(() => new WorkerAutoscaler({ minWorkers: 0 }), /bounds/);
  const autoscaler = new WorkerAutoscaler();
  assert.throws(() => autoscaler.observe({ queuedTasks: -1, currentWorkers: 1 }), /invalid/);
});

test("dynamic pool scales up with unique IDs and drains excess workers", async () => {
  const started = [];
  const stopped = [];
  const releases = new Map();
  const pool = new DynamicWorkerPool({
    size: 1,
    maxSize: 3,
    workerId: "test-worker",
    createWorker: id => ({
      start: async () => { started.push(id); await new Promise(resolve => { releases.set(id, resolve); }); },
      stop: () => { stopped.push(id); releases.get(id)?.(); }
    })
  });
  await new Promise(resolve => setImmediate(resolve));
  pool.scaleTo(3);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(pool.size, 3);
  assert.equal(new Set(started).size, 3);
  pool.scaleTo(1);
  assert.equal(stopped.length, 2);
  await new Promise(resolve => setImmediate(resolve));
  await pool.stopAll();
  assert.equal(pool.size, 0);
});

test("dynamic pool rejects unsafe target sizes", () => {
  const pool = new DynamicWorkerPool({ size: 1, maxSize: 2, workerId: "x", createWorker: () => ({ start: async () => {}, stop() {} }) });
  assert.throws(() => pool.scaleTo(3), /target/);
  assert.throws(() => new DynamicWorkerPool({ size: 1, maxSize: 33, workerId: "x", createWorker: () => ({ start() {}, stop() {} }) }), /maxSize/);
});
