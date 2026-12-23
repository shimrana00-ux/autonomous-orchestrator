import test from "node:test";
import assert from "node:assert/strict";
import { buildWorkerPool } from "../src/worker-pool.mjs";

test("worker pool creates independently identified slots", () => {
  const ids = [];
  const workers = buildWorkerPool({
    size: 3,
    workerId: "ridge-worker",
    createWorker: workerId => { ids.push(workerId); return { start() {}, stop() {} }; }
  });
  assert.equal(workers.length, 3);
  assert.deepEqual(ids, ["ridge-worker-01", "ridge-worker-02", "ridge-worker-03"]);
  assert.equal(new Set(ids).size, 3);
});

test("single-slot pool preserves the supplied worker identity", () => {
  const ids = [];
  buildWorkerPool({ size: 1, workerId: "worker-a", createWorker: id => { ids.push(id); return { start() {}, stop() {} }; } });
  assert.deepEqual(ids, ["worker-a"]);
});

test("worker pool rejects invalid concurrency limits", () => {
  for (const size of [0, -1, 1.5, 33, "many", NaN]) {
    assert.throws(() => buildWorkerPool({ size, workerId: "worker", createWorker: () => ({ start() {}, stop() {} }) }), /WORKER_CONCURRENCY/);
  }
});

test("worker pool requires valid factories and non-empty identity prefixes", () => {
  assert.throws(() => buildWorkerPool({ size: 1, workerId: " ", createWorker: () => ({ start() {}, stop() {} }) }), /workerId/);
  assert.throws(() => buildWorkerPool({ size: 1, workerId: "worker", createWorker: null }), /createWorker/);
  assert.throws(() => buildWorkerPool({ size: 1, workerId: "worker", createWorker: () => ({}) }), /start\(\) and stop\(\)/);
});
