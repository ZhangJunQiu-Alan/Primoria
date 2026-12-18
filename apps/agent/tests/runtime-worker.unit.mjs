#!/usr/bin/env node

import assert from "node:assert/strict";
import { toLangChainMessages, executeClaimedRun, RUN_ABORT } from "../src/runtime/runner.mjs";

let releaseStarted;
const started = new Promise((resolve) => {
  releaseStarted = resolve;
});
let failCalls = 0;
let finishCalls = 0;
let lastFailRetryable = null;

const run = {
  id: "shutdown-run",
  owner_id: "run-owner",
  lease_token: "shutdown-lease",
  input: {
    runId: "shutdown-run",
    threadId: "shutdown-run",
    messages: [{ id: "user-1", role: "user", content: "wait" }],
    // Client data the route merged: never the owner the tools act as.
    state: { primoria_tutor_style: "euclid", primoria_content_language: "en", primoria_owner_id: "someone-else", user_id: "someone-else" },
    forwardedProps: { config: { configurable: { primoria_owner_id: "someone-else", user_id: "someone-else" } } },
  },
};

const store = {
  async listEvents() {
    return [];
  },
  async appendEvent() {},
  async heartbeat() {
    return { active: true, cancelRequested: false };
  },
  async finish() {
    finishCalls += 1;
    return "completed";
  },
  async markCancelled() {
    return true;
  },
  async fail(_id, _lease, _error, retryable) {
    failCalls += 1;
    lastFailRetryable = retryable;
    return retryable ? "queued" : "failed";
  },
};

let streamedState;
let streamedConfig;
const waitingGraph = {
  async *streamEvents(state, config) {
    streamedState = state;
    streamedConfig = config;
    releaseStarted();
    await new Promise((resolve) => config.signal.addEventListener("abort", resolve, { once: true }));
    throw new DOMException("Agent run aborted", "AbortError");
  },
};

// Shutdown leaves the lease for stale-run recovery.
const shutdown = new AbortController();
const shutdownOutcome = executeClaimedRun({ store, graph: waitingGraph, run, leaseMs: 30_000, signal: shutdown.signal });
await started;
shutdown.abort(RUN_ABORT.shutdown);
assert.equal(await shutdownOutcome, "shutdown");
assert.equal(streamedState.primoria_tutor_style, "euclid", "tutor style stays in graph state for subagents");
assert.equal(streamedConfig.context.primoria_tutor_style, "euclid", "tutor style reaches the runtime context");
assert.equal(streamedState.primoria_content_language, "en", "resolved language stays in graph state");
assert.equal(streamedConfig.context.primoria_content_language, "en", "resolved language reaches subagent runtime context");
assert.equal(streamedConfig.configurable.thread_id, run.id, "the checkpoint thread is the run id");
for (const [where, value] of [
  ["context.primoria_owner_id", streamedConfig.context.primoria_owner_id],
  ["context.user_id", streamedConfig.context.user_id],
  ["configurable.primoria_owner_id", streamedConfig.configurable.primoria_owner_id],
  ["configurable.user_id", streamedConfig.configurable.user_id],
  ["metadata.primoria_owner_id", streamedConfig.metadata.primoria_owner_id],
  ["state.primoria_owner_id", streamedState.primoria_owner_id],
  ["state.user_id", streamedState.user_id],
]) assert.equal(value, "run-owner", `${where} is the run's owner`);
assert.equal(failCalls, 0, "shutdown must leave the lease for stale-run recovery");
assert.equal(finishCalls, 0);

// The function's time budget ending is a retryable failure.
const budget = new AbortController();
const budgetOutcome = executeClaimedRun({ store, graph: waitingGraph, run, signal: budget.signal });
await new Promise((resolve) => setImmediate(resolve));
budget.abort(Object.assign(new Error("budget"), { name: "BudgetExhaustedError" }));
assert.equal(await budgetOutcome, "queued");
assert.equal(lastFailRetryable, true, "a budget stop is retryable");

// The request's deadline fails the run instead of requeueing it.
const deadline = new AbortController();
const deadlineOutcome = executeClaimedRun({ store, graph: waitingGraph, run, signal: deadline.signal });
await new Promise((resolve) => setImmediate(resolve));
deadline.abort(RUN_ABORT.deadline);
assert.equal(await deadlineOutcome, "failed");
assert.equal(lastFailRetryable, false, "a request deadline is not retried");

// A stop that the event writer sees first ends the run cancelled.
let cancelledCalls = 0;
const stoppedStore = {
  ...store,
  async appendEvent(_id, _lease, event) {
    if (event.type !== "RUN_STARTED") throw Object.assign(new Error("Agent run was cancelled"), { code: "run_cancelled" });
  },
  async markCancelled() {
    cancelledCalls += 1;
    return true;
  },
};
const talkingGraph = { async *streamEvents() { yield { event: "on_chat_model_stream", data: { chunk: { content: "hi" } }, run_id: "r", metadata: {} }; } };
assert.equal(await executeClaimedRun({ store: stoppedStore, graph: talkingGraph, run }), "cancelled");
assert.equal(cancelledCalls, 1);

// A writer whose lease expired stops without recording anything.
const lostStore = { ...store, async appendEvent() { throw Object.assign(new Error("lost"), { code: "lease_lost" }); } };
const failsBefore = failCalls;
assert.equal(await executeClaimedRun({ store: lostStore, graph: talkingGraph, run }), "lost");
assert.equal(failCalls, failsBefore, "a lost lease records no failure");

// A normal run finishes.
const done = await executeClaimedRun({ store, graph: { async *streamEvents() {} }, run });
assert.equal(done, "completed");
assert.equal(finishCalls, 1);

// Learner images reach the model as image blocks; text-only turns stay strings.
{
  const [withImage] = toLangChainMessages([{ id: "u1", role: "user", content: [
    { type: "text", text: "what is this" },
    { type: "image", source: { type: "data", mimeType: "image/jpeg", value: "AAAA" } },
  ] }]);
  assert.deepEqual(withImage.content, [
    { type: "text", text: "what is this" },
    { type: "image_url", image_url: { url: "data:image/jpeg;base64,AAAA" } },
  ]);
  const [plain] = toLangChainMessages([{ id: "u2", role: "user", content: [{ type: "text", text: "plain" }] }]);
  assert.equal(plain.content, "plain");
}

process.stdout.write("[runtime-worker.unit] ALL CHECKS PASSED\n");
