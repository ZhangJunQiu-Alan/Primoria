#!/usr/bin/env node

import assert from "node:assert/strict";
import { mock } from "node:test";
import { setImmediate } from "node:timers/promises";
import { createRunWorker } from "../src/runtime/runner.mjs";

let releaseStarted;
const started = new Promise((resolve) => {
  releaseStarted = resolve;
});
let claimed = false;
let failCalls = 0;
let finishCalls = 0;

const run = {
  id: "shutdown-run",
  lease_token: "shutdown-lease",
  input: {
    runId: "shutdown-run",
    threadId: "shutdown-run",
    messages: [{ id: "user-1", role: "user", content: "wait" }],
    state: { primoria_tutor_style: "euclid", primoria_content_language: "en" },
    forwardedProps: {},
  },
};

const store = {
  async recoverStaleRuns() {},
  async claimNext() {
    if (claimed) return null;
    claimed = true;
    return run;
  },
  async listEvents() {
    return [];
  },
  async appendEvent() {},
  async heartbeat() {
    return { active: true, cancelRequested: false };
  },
  async finish() {
    finishCalls += 1;
  },
  async markCancelled() {},
  async fail() {
    failCalls += 1;
  },
};

let streamedState;
let streamedConfig;
const graph = {
  async *streamEvents(state, config) {
    streamedState = state;
    streamedConfig = config;
    releaseStarted();
    await new Promise((resolve) => config.signal.addEventListener("abort", resolve, { once: true }));
    throw new DOMException("Agent run aborted", "AbortError");
  },
};

const worker = createRunWorker({ store, graph, concurrency: 1, leaseMs: 30_000, pollMs: 5 });
await worker.start();
await started;
await worker.stop(5);
assert.equal(streamedState.primoria_tutor_style, "euclid", "tutor style stays in graph state for subagents");
assert.equal(streamedConfig.context.primoria_tutor_style, "euclid", "tutor style reaches the runtime context");
assert.equal(streamedState.primoria_content_language, "en", "resolved language stays in graph state");
assert.equal(streamedConfig.context.primoria_content_language, "en", "resolved language reaches subagent runtime context");

assert.equal(failCalls, 0, "shutdown must leave the lease for stale-run recovery");
assert.equal(finishCalls, 0);
assert.equal(worker.activeCount(), 0);

mock.timers.enable({ apis: ["setTimeout"] });
const random = mock.method(Math, "random", () => 0.5);
let claimCalls = 0;
let queued = false;
const idleWorker = createRunWorker({
  store: {
    ...store,
    async claimNext() {
      claimCalls += 1;
      if (!queued) return null;
      queued = false;
      return run;
    },
  },
  graph: { async *streamEvents() {} },
  concurrency: 1,
  pollMs: 250,
  pollMaxMs: 1_000,
});
async function pollAfter(ms, expectedClaims) {
  mock.timers.tick(ms - 1);
  await setImmediate();
  assert.equal(claimCalls, expectedClaims - 1);
  mock.timers.tick(1);
  await setImmediate();
  assert.equal(claimCalls, expectedClaims);
}

try {
  await idleWorker.start();
  await setImmediate();
  assert.equal(claimCalls, 1);
  await pollAfter(250, 2);
  await pollAfter(500, 3);
  await pollAfter(1_000, 4);
  await pollAfter(1_000, 5);
  queued = true;
  idleWorker.wake();
  await setImmediate();
  assert.equal(finishCalls, 1, "enqueue wakes a capped slot without advancing its timer");
  assert.equal(claimCalls, 7, "the worker immediately claims again after finishing a run");
  await pollAfter(250, 8);
  await pollAfter(500, 9);
  const stopped = await Promise.race([idleWorker.stop().then(() => true), setImmediate(false)]);
  assert(stopped, "stopping must drain a capped idle worker without advancing its timer");
  mock.timers.tick(1_000);
  await setImmediate();
  assert.equal(claimCalls, 9, "stopping cancels the timer and prevents another claim");
} finally {
  await idleWorker.stop();
  random.mock.restore();
  mock.timers.reset();
}
process.stdout.write("[runtime-worker.unit] ALL CHECKS PASSED\n");
