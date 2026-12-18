#!/usr/bin/env node
// DB e2e for the in-process tutor runtime used by the web app's chat route:
// create + execute + stream, retries, failures after output, the time-budget
// stop, cross-instance stop by client thread (and its ordering against newer
// messages), the stream deadline and draining ended runs.

import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import { startScriptedOpenAIServer } from "./helpers/scripted-openai-server.mjs";

const databaseUrl = process.env.TEST_DATABASE_URL;
const databaseName = databaseUrl ? new URL(databaseUrl).pathname.replace(/^\//, "") : "";
if (!databaseUrl || !/test/i.test(databaseName) || databaseUrl === process.env.DATABASE_URL) {
  process.stderr.write("[runtime-inline.db.e2e] TEST_DATABASE_URL must be an isolated test database\n");
  process.exit(1);
}

const modelServer = await startScriptedOpenAIServer();
process.env.DATABASE_URL = databaseUrl;
process.env.AI_PROVIDER = "openai-compatible";
process.env.OPENAI_API_KEY = "fake";
process.env.OPENAI_BASE_URL = modelServer.baseUrl;
process.env.OPENAI_MODEL = "test";
delete process.env.AI_MODEL_TUTOR;

const { migrateAgentRuntime } = await import("../src/runtime/migrate.mjs");
await migrateAgentRuntime(databaseUrl);
const inline = await import("../src/runtime/inline.mjs");
const postgres = (await import("postgres")).default;
const sql = postgres(databaseUrl, { max: 1, prepare: false, onnotice: () => {} });

const ownerId = "inline-test-owner";

/** @param {string} content @param {{ clientThreadId?: string, owner?: string }} [options] */
function runInput(content, options = {}) {
  const runId = `run_${randomUUID()}`;
  const owner = options.owner ?? ownerId;
  return inline.parseTutorRunInput({
    threadId: runId,
    runId,
    state: { primoria_owner_id: owner, user_id: owner, primoria_client_thread_id: options.clientThreadId ?? null },
    messages: [{ id: `message_${randomUUID()}`, role: "user", content }],
    tools: [],
    context: [],
    forwardedProps: { config: { configurable: { primoria_owner_id: owner }, metadata: { primoria_owner_id: owner } } },
  });
}

/** @param {string} runId @param {{ deadlineAt?: number }} [options] */
async function collect(runId, options = {}) {
  const events = [];
  for await (const event of inline.streamTutorRunEvents(runId, ownerId, options)) events.push(event);
  return events;
}

/** @param {string} runId */
async function runRow(runId) {
  const [row] = await sql`select status, attempts, error_category from agent_runtime.runs where id = ${runId}`;
  return row;
}

try {
  // 1. Create, execute in-process, stream to the end.
  {
    const input = runInput("hello");
    const { runId, execution, created } = await inline.startTutorRun(input, ownerId);
    assert.ok(execution, "a new run is claimed and executed by the creating request");
    assert.equal(created, true);
    const events = await collect(runId);
    assert.equal(await execution, "completed");
    assert.deepEqual(events.map((event) => event.type), [
      "RUN_STARTED",
      "TEXT_MESSAGE_START",
      "TEXT_MESSAGE_CONTENT",
      "TEXT_MESSAGE_END",
      "RUN_FINISHED",
    ]);
    assert.deepEqual(await runRow(runId), { status: "completed", attempts: 1, error_category: null });
    const [row] = await sql`select lease_owner, started_at is not null as started, released_at from agent_runtime.runs where id = ${runId}`;
    assert.equal(row.started, true);
    assert.ok(row.released_at, "a run releases its checkpoints as it ends");
    assert.equal((await sql`select count(*)::int as n from agent_runtime.checkpoints where thread_id = ${runId}`)[0].n, 0);
    assert.equal((await sql`select count(*)::int as n from agent_runtime.checkpoint_blobs where thread_id = ${runId}`)[0].n, 0);

    // Replaying the same input streams the stored run; nothing executes again.
    const replay = await inline.startTutorRun(input, ownerId);
    assert.equal(replay.execution, null);
    assert.equal(replay.created, false, "a repeated request only watches the run");
    assert.deepEqual((await collect(runId)).map((event) => event.type), events.map((event) => event.type));

    // Another owner can neither take over nor read the run.
    await assert.rejects(inline.startTutorRun(input, "someone-else"), /another owner/);
    await assert.rejects(inline.streamTutorRunEvents(runId, "someone-else").next(), /not found/);
  }

  // 2. A transient failure before any output is retried inside the call.
  {
    const { runId, execution } = await inline.startTutorRun(runInput("PRE_OUTPUT_RETRY_MARKER"), ownerId);
    const events = await collect(runId);
    assert.equal(await execution, "completed");
    assert.ok(events.some((event) => event.type === "TEXT_MESSAGE_CONTENT" && event.delta === "recovered after retry"));
    assert.equal((await runRow(runId)).status, "completed");
  }

  // 3. A failure after visible output is never replayed.
  {
    const { runId, execution } = await inline.startTutorRun(runInput("POST_OUTPUT_FAILURE_MARKER"), ownerId);
    const events = await collect(runId);
    assert.equal(await execution, "failed");
    assert.ok(events.some((event) => event.type === "TEXT_MESSAGE_CONTENT" && event.delta === "visible partial output"));
    assert.equal(events.at(-1)?.type, "RUN_ERROR");
    assert.equal((await runRow(runId)).status, "failed");
  }

  // 4. The function's time budget stops a run that produced nothing yet: it is
  //    requeued, and the job executor finishes it.
  {
    const budget = new AbortController();
    budget.abort("budget");
    const input = runInput("hello");
    const { runId, execution } = await inline.startTutorRun(input, ownerId, { signal: budget.signal });
    assert.equal(await execution, "queued");
    assert.deepEqual(await runRow(runId), { status: "queued", attempts: 1, error_category: "transient" });
    await delay(1_100); // first retry backoff is 1 s
    // A repeated request for the requeued run only watches it: its own
    // signal or deadline must not be the one that ends the retry.
    const repeated = await inline.startTutorRun(input, ownerId, { signal: budget.signal });
    assert.equal(repeated.runId, runId);
    assert.equal(repeated.created, false);
    assert.equal(repeated.execution, null, "a repeated request does not execute the queued retry");
    assert.deepEqual(await runRow(runId), { status: "queued", attempts: 1, error_category: "transient" });
    // Earlier suites share this database: keep their queued runs out of the claim.
    await sql`update agent_runtime.runs set next_attempt_at = now() + interval '1 day' where status = 'queued' and id <> ${runId}`;
    const claimed = await inline.claimNextTutorRun("executor-test");
    assert.equal(claimed?.id, runId);
    assert.equal(await inline.executeTutorRun(claimed), "completed");
    assert.deepEqual(await runRow(runId), { status: "completed", attempts: 2, error_category: "transient" });
    const events = await collect(runId);
    assert.equal(events.filter((event) => event.type === "RUN_STARTED").length, 1, "a resumed run does not restart its stream");
    assert.equal(events.at(-1)?.type, "RUN_FINISHED");
  }

  // 5. Stop from any instance: cancel by the client's thread id.
  {
    const clientThreadId = `client_${randomUUID()}`;
    const input = runInput("hello", { clientThreadId });
    await sql`
      insert into agent_runtime.runs (id, thread_id, owner_id, input, input_hash, max_attempts)
      values (${input.runId}, ${input.threadId}, ${ownerId}, ${sql.json(input)}, 'test', 2)
    `;
    assert.equal(await inline.cancelTutorRunsForClientThread("someone-else", clientThreadId), 0);
    assert.equal(await inline.cancelTutorRunsForClientThread(ownerId, clientThreadId), 1);
    assert.equal((await runRow(input.runId)).status, "cancelled");
    const events = await collect(input.runId);
    assert.deepEqual(events.map((event) => [event.type, event.code]), [["RUN_ERROR", "cancelled"]]);
  }

  // 6. A stream that outlives its deadline ends with an error, not silence.
  {
    const input = runInput("hello");
    await sql`
      insert into agent_runtime.runs (id, thread_id, owner_id, input, input_hash, max_attempts, next_attempt_at)
      values (${input.runId}, ${input.threadId}, ${ownerId}, ${sql.json(input)}, 'test', 2, now() + interval '1 hour')
    `;
    const events = await collect(input.runId, { deadlineAt: Date.now() + 300 });
    assert.deepEqual(events.map((event) => [event.type, event.code]), [["RUN_ERROR", "timeout"]]);
    assert.equal((await runRow(input.runId)).status, "cancelled", "a run the learner was told ended cannot finish later");
  }

  // 7. A stop pressed while the run request was still being prepared.
  {
    const clientThreadId = `client_${randomUUID()}`;
    const requestedAt = Date.now() - 1_000;
    assert.equal(await inline.cancelTutorRunsForClientThread(ownerId, clientThreadId), 0, "nothing to cancel yet");
    const early = runInput("hello", { clientThreadId });
    const started = await inline.startTutorRun(early, ownerId, { requestedAt });
    assert.equal(started.execution, null, "a run requested before the stop never executes");
    assert.equal((await runRow(early.runId)).status, "cancelled");
    const later = runInput("hello", { clientThreadId });
    const next = await inline.startTutorRun(later, ownerId, { requestedAt: Date.now() + 1_000 });
    assert.ok(next.execution, "a run requested after the stop runs");
    assert.equal(await next.execution, "completed");
  }

  // 8. A stop aborts a run executing on this instance at once, mid-stream.
  {
    const clientThreadId = `client_${randomUUID()}`;
    const input = runInput("SLOW_STREAM_MARKER", { clientThreadId });
    const { runId, execution } = await inline.startTutorRun(input, ownerId);
    for (let i = 0; i < 100; i += 1) {
      const [row] = await sql`select count(*)::int as n from agent_runtime.events where run_id = ${runId} and event->>'type' = 'TEXT_MESSAGE_CONTENT'`;
      if (row.n > 0) break;
      await delay(50);
    }
    const stoppedAt = Date.now();
    assert.equal(await inline.cancelTutorRunsForClientThread(ownerId, clientThreadId), 1);
    assert.equal(await execution, "cancelled");
    assert.ok(Date.now() - stoppedAt < 5_000, "the stop did not wait for the model or the heartbeat");
    const events = await collect(runId);
    assert.equal(events.at(-1)?.code, "cancelled");
    assert.equal(events.filter((event) => event.type === "RUN_ERROR").length, 1, "one terminal event");
  }

  // 9. A stop that reaches the store late (after the learner already sent a
  // newer message on the thread) leaves the newer message running, here and
  // in the store.
  {
    const clientThreadId = `client_${randomUUID()}`;
    const stopPressedAt = Date.now();
    const newer = runInput("SLOW_STREAM_MARKER", { clientThreadId });
    const { runId, execution } = await inline.startTutorRun(newer, ownerId, { requestedAt: stopPressedAt + 500 });
    assert.ok(execution);
    for (let i = 0; i < 100; i += 1) {
      const [row] = await sql`select count(*)::int as n from agent_runtime.events where run_id = ${runId} and event->>'type' = 'TEXT_MESSAGE_CONTENT'`;
      if (row.n > 0) break;
      await delay(50);
    }
    assert.equal(await inline.cancelTutorRunsForClientThread(ownerId, clientThreadId, stopPressedAt), 0, "the stop was for an earlier message");
    const settled = await Promise.race([execution.then(() => "settled"), delay(500).then(() => "running")]);
    assert.equal(settled, "running", "the newer run was not aborted locally");
    assert.equal((await runRow(runId)).status, "running");
    assert.equal(await inline.cancelTutorRunsForClientThread(ownerId, clientThreadId, Date.now()), 1);
    assert.equal(await execution, "cancelled");
  }

  // 10. An ended run's log is drained to its terminal event, even when it ends
  // exactly on a page boundary after the stream deadline: no invented timeout.
  for (const total of [200, 400]) {
    const input = runInput("hello");
    const { runId, execution } = await inline.startTutorRun(input, ownerId);
    assert.equal(await execution, "completed");
    await sql`delete from agent_runtime.events where run_id = ${runId}`;
    const messageId = `message_${randomUUID()}`;
    const events = [
      { type: "RUN_STARTED", threadId: input.threadId, runId },
      { type: "TEXT_MESSAGE_START", messageId, role: "assistant" },
      ...Array.from({ length: total - 4 }, (_, index) => ({ type: "TEXT_MESSAGE_CONTENT", messageId, delta: `${index} ` })),
      { type: "TEXT_MESSAGE_END", messageId },
      { type: "RUN_FINISHED", threadId: input.threadId, runId },
    ];
    for (const event of events) await sql`insert into agent_runtime.events (run_id, event) values (${runId}, ${sql.json(event)})`;
    const streamed = await collect(runId, { deadlineAt: Date.now() - 1 });
    assert.equal(streamed.length, total, `${total} events`);
    assert.equal(streamed.at(-1)?.type, "RUN_FINISHED");
    assert.equal(streamed.filter((event) => event.type === "RUN_ERROR").length, 0);
    assert.equal((await runRow(runId)).status, "completed");
  }

  // 12. A watching stream that reaches its deadline leaves the run running.
  {
    const input = runInput("hello");
    await sql`
      insert into agent_runtime.runs (id, thread_id, owner_id, input, input_hash, max_attempts, status, attempts,
        lease_owner, lease_token, lease_expires_at, heartbeat_at, started_at)
      values (${input.runId}, ${input.threadId}, ${ownerId}, ${sql.json(input)}, 'test', 2, 'running', 1,
        'other-instance', 'other-token', now() + interval '1 minute', now(), now())
    `;
    const watched = [];
    for await (const event of inline.streamTutorRunEvents(input.runId, ownerId, { deadlineAt: Date.now() - 1, cancelOnDeadline: false })) watched.push(event);
    assert.deepEqual(watched.map((event) => [event.type, event.code]), [["RUN_ERROR", "timeout"]]);
    const [row] = await sql`select status, cancel_requested_at from agent_runtime.runs where id = ${input.runId}`;
    assert.equal(row.status, "running");
    assert.equal(row.cancel_requested_at, null, "the watcher did not stop the run");
  }

  // 11. The run finishes between the stream's last read and its deadline stop:
  // the learner gets the run's own ending, not an invented timeout.
  {
    const input = runInput("hello");
    const runId = input.runId;
    await sql`
      insert into agent_runtime.runs (id, thread_id, owner_id, input, input_hash, max_attempts, status, attempts,
        lease_owner, lease_token, lease_expires_at, heartbeat_at, started_at)
      values (${runId}, ${input.threadId}, ${ownerId}, ${sql.json(input)}, 'test', 2, 'running', 1,
        'other-instance', 'other-token', now() + interval '1 minute', now(), now())
    `;
    await sql`insert into agent_runtime.events (run_id, event) values (${runId}, ${sql.json({ type: "RUN_STARTED", threadId: input.threadId, runId })})`;
    const executor = postgres(databaseUrl, { max: 1, prepare: false, onnotice: () => {} });
    try {
      // The executor holds the run row while it records the ending, so the
      // stream's deadline stop waits behind it and then finds the run ended.
      let release = () => {};
      let locked = () => {};
      const held = new Promise((resolve) => { release = resolve; });
      const lockTaken = new Promise((resolve) => { locked = resolve; });
      const finishing = executor.begin(async (tx) => {
        await tx`select id from agent_runtime.runs where id = ${runId} for update`;
        locked();
        await held;
        await tx`insert into agent_runtime.events (run_id, event) values (${runId}, ${tx.json({ type: "RUN_FINISHED", threadId: input.threadId, runId })})`;
        await tx`update agent_runtime.runs set status = 'completed', completed_at = now(), lease_owner = null, lease_token = null, lease_expires_at = null where id = ${runId}`;
      });
      await lockTaken;
      const streaming = collect(runId, { deadlineAt: Date.now() - 1 });
      await delay(300);
      release();
      await finishing;
      const streamed = await streaming;
      assert.deepEqual(streamed.map((event) => event.type), ["RUN_STARTED", "RUN_FINISHED"]);
      assert.equal((await runRow(runId)).status, "completed");
    } finally {
      await executor.end({ timeout: 5 });
    }
  }

  process.stdout.write("[runtime-inline.db.e2e] ALL CHECKS PASSED\n");
} finally {
  await sql.end({ timeout: 5 });
  await modelServer.close();
}
process.exit(process.exitCode ?? 0);
