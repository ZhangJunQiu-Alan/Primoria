#!/usr/bin/env node

import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { PostgresSaver } from "@langchain/langgraph-checkpoint-postgres";
import postgres from "postgres";
import { migrateAgentRuntime } from "../src/runtime/migrate.mjs";
import { createRunStore } from "../src/runtime/run-store.mjs";

const databaseUrl = process.env.TEST_DATABASE_URL;
const databaseName = databaseUrl ? new URL(databaseUrl).pathname.replace(/^\//, "") : "";
if (!databaseUrl || !/test/i.test(databaseName) || databaseUrl === process.env.DATABASE_URL) {
  process.stderr.write("[runtime-store.db] TEST_DATABASE_URL must be an isolated test database\n");
  process.exit(1);
}

await migrateAgentRuntime(databaseUrl);
const checkpointer = PostgresSaver.fromConnString(databaseUrl, { schema: "agent_runtime" });
await checkpointer.setup();
const store = createRunStore(databaseUrl);
const sql = postgres(databaseUrl, { prepare: false, onnotice: () => {} });
const runId = `run_${randomUUID()}`;
const input = {
  threadId: `thread_${randomUUID()}`,
  runId,
  state: { primoria_owner_id: "runtime_test_owner" },
  messages: [{ id: "message-1", role: "user", content: "hello" }],
  tools: [],
  context: [],
  forwardedProps: {},
};

try {
  const created = await store.ensureRun(input);
  assert.equal(created.status, "queued");
  assert.equal(await store.getRun(runId, "other_owner"), null);
  assert.equal((await store.getRun(runId, "runtime_test_owner")).id, runId);
  assert.equal((await store.ensureRun(input)).id, runId);
  await assert.rejects(() => store.ensureRun({ ...input, messages: [{ ...input.messages[0], content: "different" }] }), /different request/);

  const claimed = await store.claimNext("runtime-test-worker", 30_000);
  assert.equal(claimed.id, runId);
  await store.appendEvent(runId, claimed.lease_token, { type: "RUN_STARTED", threadId: input.threadId, runId });
  assert.equal((await store.heartbeat(runId, claimed.lease_token, 30_000)).active, true);
  assert.equal(await store.finish(runId, claimed.lease_token, { type: "RUN_FINISHED", threadId: input.threadId, runId }), "completed");
  assert.equal((await store.getRun(runId)).status, "completed");
  assert.equal(await store.finish(runId, claimed.lease_token, { type: "RUN_FINISHED", threadId: input.threadId, runId }), "lost", "a finished run cannot finish twice");
  assert.deepEqual((await store.listEvents(runId)).map((row) => row.event.type), ["RUN_STARTED", "RUN_FINISHED"]);
  assert.equal((await store.readStreamBatch(runId, 0, "runtime_test_owner")).events.length, 2);
  assert.equal(await store.readStreamBatch(runId, 0, "other_owner"), null);

  const cancelledId = `run_${randomUUID()}`;
  await store.ensureRun({ ...input, runId: cancelledId });
  assert.equal(await store.cancel(cancelledId), true);
  assert.equal((await store.getRun(cancelledId)).status, "cancelled");
  const cancelledRetryId = await store.retry(cancelledId);
  assert.notEqual(cancelledRetryId, cancelledId);
  assert.equal((await store.getRun(cancelledId)).status, "cancelled");
  assert.equal((await store.getRun(cancelledRetryId)).status, "queued");
  assert.equal((await store.getRun(cancelledRetryId)).input.runId, cancelledRetryId);
  assert.equal((await store.listEvents(cancelledRetryId)).length, 0);
  await sql`update agent_runtime.runs set next_attempt_at = now() + interval '1 hour' where id = ${cancelledRetryId}`;

  const retryId = `run_${randomUUID()}`;
  await store.ensureRun({ ...input, runId: retryId });
  const retryClaim = await store.claimNext("runtime-test-worker", 30_000);
  assert.equal(retryClaim.id, retryId);
  assert.equal(await store.fail(retryId, retryClaim.lease_token, new Error("temporary timeout"), true), "queued");
  assert.equal((await store.getRun(retryId)).status, "queued");

  const sideEffectId = `run_${randomUUID()}`;
  await store.ensureRun({ ...input, runId: sideEffectId });
  await sql`update agent_runtime.runs set next_attempt_at = now() + interval '1 hour' where id = ${retryId}`;
  const sideEffectClaim = await store.claimNext("runtime-test-worker", 30_000);
  assert.equal(sideEffectClaim.id, sideEffectId);
  await store.appendEvent(sideEffectId, sideEffectClaim.lease_token, { type: "TOOL_CALL_START", toolCallId: "tool-side-effect" });
  assert.equal(await store.fail(sideEffectId, sideEffectClaim.lease_token, new Error("connection reset"), true), "failed");
  assert.equal((await store.getRun(sideEffectId)).status, "failed");

  const recoverableId = `run_${randomUUID()}`;
  await store.ensureRun({ ...input, runId: recoverableId });
  const recoverableClaim = await store.claimNext("runtime-test-worker", 30_000);
  assert.equal(recoverableClaim.id, recoverableId);
  await store.appendEvent(recoverableId, recoverableClaim.lease_token, { type: "RUN_STARTED", threadId: input.threadId, runId: recoverableId });
  await sql`update agent_runtime.runs set lease_expires_at = now() - interval '1 second' where id = ${recoverableId}`;
  await store.recoverStaleRuns();
  assert.equal((await store.getRun(recoverableId)).status, "queued");

  const interruptedId = `run_${randomUUID()}`;
  await store.ensureRun({ ...input, runId: interruptedId });
  await sql`update agent_runtime.runs set next_attempt_at = now() + interval '1 hour' where id in (${retryId}, ${recoverableId})`;
  const interruptedClaim = await store.claimNext("runtime-test-worker", 30_000);
  assert.equal(interruptedClaim.id, interruptedId);
  await store.appendEvent(interruptedId, interruptedClaim.lease_token, { type: "TEXT_MESSAGE_CONTENT", messageId: "m", delta: "partial" });
  await sql`update agent_runtime.runs set lease_expires_at = now() - interval '1 second' where id = ${interruptedId}`;
  await store.recoverStaleRuns();
  assert.equal((await store.getRun(interruptedId)).status, "failed");
  assert.equal((await store.listEvents(interruptedId)).at(-1).event.code, "interrupted");

  // A stop requested while a run is executing is authoritative: the writer
  // cannot add output, and the run ends cancelled whichever way it ends.
  for (const ending of ["finish", "fail", "append"]) {
    const stoppedId = `run_${randomUUID()}`;
    await store.ensureRun({ ...input, runId: stoppedId });
    await sql`update agent_runtime.runs set next_attempt_at = now() + interval '1 hour' where status = 'queued' and id <> ${stoppedId}`;
    const stoppedClaim = await store.claimNext("runtime-test-worker", 30_000);
    assert.equal(stoppedClaim.id, stoppedId);
    await store.appendEvent(stoppedId, stoppedClaim.lease_token, { type: "RUN_STARTED", threadId: input.threadId, runId: stoppedId });
    assert.equal(await store.cancel(stoppedId, "runtime_test_owner"), true);
    if (ending === "finish") {
      assert.equal(await store.finish(stoppedId, stoppedClaim.lease_token, { type: "RUN_FINISHED" }), "cancelled");
    } else if (ending === "fail") {
      assert.equal(await store.fail(stoppedId, stoppedClaim.lease_token, new Error("timeout"), true), "cancelled");
    } else {
      await assert.rejects(
        store.appendEvent(stoppedId, stoppedClaim.lease_token, { type: "TEXT_MESSAGE_CONTENT", messageId: "m", delta: "late" }),
        (error) => error.code === "run_cancelled",
      );
      assert.equal(await store.markCancelled(stoppedId, stoppedClaim.lease_token), true);
    }
    assert.equal((await store.getRun(stoppedId)).status, "cancelled", `stop then ${ending}`);
    const types = (await store.listEvents(stoppedId)).map((row) => row.event.type);
    assert.equal(types.filter((type) => type === "RUN_FINISHED").length, 0, `stop then ${ending}: no finish event`);
    assert.equal(types.at(-1), "RUN_ERROR");
  }

  // A writer whose lease expired cannot append.
  {
    const lapsedId = `run_${randomUUID()}`;
    await store.ensureRun({ ...input, runId: lapsedId });
    await sql`update agent_runtime.runs set next_attempt_at = now() + interval '1 hour' where status = 'queued' and id <> ${lapsedId}`;
    const lapsedClaim = await store.claimNext("runtime-test-worker", 30_000);
    await sql`update agent_runtime.runs set lease_expires_at = now() - interval '1 second' where id = ${lapsedId}`;
    await assert.rejects(
      store.appendEvent(lapsedId, lapsedClaim.lease_token, { type: "RUN_STARTED" }),
      (error) => error.code === "lease_lost",
    );
    assert.equal(await store.recoverStaleRuns(), 1);
    assert.equal((await store.getRun(lapsedId)).status, "queued", "nothing was shown, so it retries");
    await sql`update agent_runtime.runs set next_attempt_at = now() + interval '1 hour' where id = ${lapsedId}`;
  }

  // Executor writes need a live lease: once it lapses, the run belongs to
  // recovery and a late executor is told it lost the run.
  for (const write of ["heartbeat", "finish", "fail", "markCancelled"]) {
    const lapsedId = `run_${randomUUID()}`;
    await store.ensureRun({ ...input, runId: lapsedId });
    await sql`update agent_runtime.runs set next_attempt_at = now() + interval '1 hour' where status = 'queued' and id <> ${lapsedId}`;
    const lapsedClaim = await store.claimNext("runtime-test-worker", 30_000);
    assert.equal(lapsedClaim.id, lapsedId);
    await sql`update agent_runtime.runs set lease_expires_at = now() - interval '1 second' where id = ${lapsedId}`;
    if (write === "heartbeat") assert.deepEqual(await store.heartbeat(lapsedId, lapsedClaim.lease_token, 30_000), { active: false, cancelRequested: false });
    if (write === "finish") assert.equal(await store.finish(lapsedId, lapsedClaim.lease_token, { type: "RUN_FINISHED" }), "lost");
    if (write === "fail") assert.equal(await store.fail(lapsedId, lapsedClaim.lease_token, new Error("late"), true), "lost");
    if (write === "markCancelled") assert.equal(await store.markCancelled(lapsedId, lapsedClaim.lease_token), false);
    const row = await store.getRun(lapsedId);
    assert.equal(row.status, "running", `${write} after the lease lapsed changes nothing`);
    assert.ok(new Date(row.lease_expires_at).getTime() < Date.now(), `${write} did not renew the lease`);
    assert.equal((await store.listEvents(lapsedId)).length, 0);
    assert.equal(await store.recoverStaleRuns(), 1);
    await sql`update agent_runtime.runs set next_attempt_at = now() + interval '1 hour' where id = ${lapsedId}`;
  }

  // The same for a write that started while the lease was live and took the
  // run's lock only after it lapsed: an event write holds that lock without
  // changing the row, and a condition decided before the wait is not checked
  // again.
  for (const write of ["appendEvent", "heartbeat", "finish", "fail", "markCancelled"]) {
    const lapsedId = `run_${randomUUID()}`;
    await store.ensureRun({ ...input, runId: lapsedId });
    await sql`update agent_runtime.runs set next_attempt_at = now() + interval '1 hour' where status = 'queued' and id <> ${lapsedId}`;
    const lapsedClaim = await store.claimNext("runtime-test-worker", 30_000);
    assert.equal(lapsedClaim.id, lapsedId);
    const token = lapsedClaim.lease_token;
    await sql`update agent_runtime.runs set lease_expires_at = now() + interval '1 second' where id = ${lapsedId}`;
    const [{ lease_expires_at: leaseBefore }] = await sql`select lease_expires_at from agent_runtime.runs where id = ${lapsedId}`;
    const holder = await sql.reserve();
    await holder`begin`;
    await holder`select id from agent_runtime.runs where id = ${lapsedId} for update`;
    const writing =
      write === "appendEvent"
        ? store.appendEvent(lapsedId, token, { type: "RUN_STARTED" }).then(() => "written", (error) => error.code)
        : write === "heartbeat"
          ? store.heartbeat(lapsedId, token, 30_000).then((result) => (result.active ? "renewed" : "lost"))
          : write === "finish"
            ? store.finish(lapsedId, token, { type: "RUN_FINISHED" })
            : write === "fail"
              ? store.fail(lapsedId, token, new Error("late"), true)
              : store.markCancelled(lapsedId, token).then((done) => (done ? "cancelled" : "lost"));
    await new Promise((resolve) => setTimeout(resolve, 1_500));
    // By the database's clock (it may run in a VM that lags the host).
    for (let tries = 0; ; tries += 1) {
      const [{ past }] = await sql`select lease_expires_at < clock_timestamp() as past from agent_runtime.runs where id = ${lapsedId}`;
      if (past) break;
      assert.ok(tries < 150, "the lease never lapsed by the database clock");
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    await holder`commit`;
    holder.release();
    assert.equal(await writing, write === "appendEvent" ? "lease_lost" : "lost", `${write} that waited past the lease is refused`);
    const row = await store.getRun(lapsedId);
    assert.equal(row.status, "running", `${write} that waited past the lease changes nothing`);
    assert.equal(new Date(row.lease_expires_at).getTime(), new Date(leaseBefore).getTime(), `${write} did not renew the lease`);
    assert.equal((await store.listEvents(lapsedId)).length, 0, `${write} wrote no event`);
    assert.equal(await store.recoverStaleRuns(), 1);
    await sql`update agent_runtime.runs set next_attempt_at = now() + interval '1 hour' where id = ${lapsedId}`;
  }

  // A stop covers the runs whose request arrived before it, whichever order
  // the stop and the run reach the store in; a newer message is left alone.
  {
    const owner = "runtime_test_owner";
    const clientThreadId = `client_${randomUUID()}`;
    const threadInput = (id) => ({ ...input, runId: id, state: { ...input.state, primoria_client_thread_id: clientThreadId } });
    const stopAt = Date.now();
    assert.deepEqual(await store.cancelActiveForClientThread(owner, clientThreadId, stopAt), [], "nothing to cancel yet");

    const earlierId = `run_${randomUUID()}`;
    const earlier = await store.ensureRun(threadInput(earlierId), owner, { requestedAtMs: stopAt - 1_000 });
    assert.equal(earlier.status, "cancelled", "a request older than the stop is created cancelled");
    assert.equal(await store.claimRun(earlierId, "runtime-test-worker", 30_000), null, "no executor can claim it");
    assert.equal((await store.ensureRun(threadInput(earlierId), owner, { requestedAtMs: stopAt - 1_000 })).status, "cancelled");
    assert.deepEqual((await store.listEvents(earlierId)).map((row) => row.event.code), ["cancelled"]);

    const newerId = `run_${randomUUID()}`;
    assert.equal((await store.ensureRun(threadInput(newerId), owner, { requestedAtMs: stopAt + 1_000 })).status, "queued");
    assert.deepEqual(await store.cancelActiveForClientThread(owner, clientThreadId, stopAt), [], "a late stop leaves the newer run");
    assert.equal((await store.getRun(newerId)).status, "queued");
    assert.deepEqual(await store.cancelActiveForClientThread(owner, clientThreadId, stopAt + 2_000), [newerId]);
    assert.equal((await store.getRun(newerId)).status, "cancelled");

    // Concurrent stop and creation: the run never escapes as claimable.
    for (let round = 0; round < 20; round += 1) {
      const racedThread = `client_${randomUUID()}`;
      const racedId = `run_${randomUUID()}`;
      const racedAt = Date.now();
      await Promise.all([
        store.cancelActiveForClientThread(owner, racedThread, racedAt),
        store.ensureRun({ ...input, runId: racedId, state: { ...input.state, primoria_client_thread_id: racedThread } }, owner, { requestedAtMs: racedAt - 1 }),
      ]);
      assert.equal((await store.getRun(racedId)).status, "cancelled", `round ${round}`);
    }
  }

  // A run created with a claim is never visible as queued to other executors.
  {
    await sql`update agent_runtime.runs set next_attempt_at = now() + interval '1 hour' where status = 'queued'`;
    const claimedRunId = `run_${randomUUID()}`;
    const created = await store.ensureRun({ ...input, runId: claimedRunId }, undefined, { claim: { workerId: "request-worker", leaseMs: 30_000 } });
    assert.equal(created.claimed, true);
    assert.equal(created.status, "running");
    assert.equal(created.attempts, 1);
    assert.equal(created.lease_owner, "request-worker");
    assert.ok(created.lease_token);
    assert.equal(await store.claimNext("other-worker", 30_000), null, "no other executor can take it");
    const again = await store.ensureRun({ ...input, runId: claimedRunId }, undefined, { claim: { workerId: "request-worker", leaseMs: 30_000 } });
    assert.equal(again.claimed, false, "an existing run is never claimed by creation");
    assert.equal(await store.finish(claimedRunId, created.lease_token, { type: "RUN_FINISHED" }), "completed");
  }

  // A finished run keeps its input without the inline image data, and its
  // checkpoints (keyed by run id) are released.
  {
    const imageRunId = `run_${randomUUID()}`;
    // Photo-like bytes: they do not compress in storage.
    const imageData = randomBytes(200_000).toString("base64");
    const imageInput = {
      ...input,
      runId: imageRunId,
      messages: [{ id: "message-image", role: "user", content: [{ type: "text", text: "what is this?" }, { type: "image", source: { type: "data", mimeType: "image/png", value: imageData } }] }],
    };
    await store.ensureRun(imageInput);
    await sql`update agent_runtime.runs set next_attempt_at = now() + interval '1 hour' where status = 'queued' and id <> ${imageRunId}`;
    const imageClaim = await store.claimNext("runtime-test-worker", 30_000);
    assert.equal(imageClaim.id, imageRunId);
    await sql`
      insert into agent_runtime.checkpoints (thread_id, checkpoint_ns, checkpoint_id, checkpoint, metadata)
      values (${imageRunId}, '', 'checkpoint-image', ${sql.json({ v: 1 })}, ${sql.json({})})
    `;
    await sql`
      insert into agent_runtime.checkpoint_blobs (thread_id, checkpoint_ns, channel, version, type, blob)
      values (${imageRunId}, '', 'messages', '1', 'json', ${Buffer.from(imageData)})
    `;
    await store.compactFinishedRuns();
    await store.releaseFinishedRun(imageRunId);
    assert.equal((await store.getRun(imageRunId)).released_at, null, "a running run keeps its input");
    assert.equal((await sql`select count(*)::int as n from agent_runtime.checkpoint_blobs where thread_id = ${imageRunId}`)[0].n, 1, "a running run keeps its checkpoints");
    assert.equal(await store.finish(imageRunId, imageClaim.lease_token, { type: "RUN_FINISHED" }), "completed");
    assert.ok(await store.compactFinishedRuns() >= 1);
    const compacted = await store.getRun(imageRunId);
    assert.ok(compacted.released_at);
    assert.equal(JSON.stringify(compacted.input).includes(imageData.slice(0, 64)), false, "the image data is gone");
    assert.equal(compacted.input.messages[0].content[0].text, "what is this?");
    for (const table of ["checkpoints", "checkpoint_blobs", "checkpoint_writes"]) {
      assert.equal((await sql`select count(*)::int as n from ${sql(`agent_runtime.${table}`)} where thread_id = ${imageRunId}`)[0].n, 0, `${table} released`);
    }
    assert.equal(await store.compactFinishedRuns(), 0, "each run is released once");

    // A small image (a few hundred bytes) is released too.
    const smallRunId = `run_${randomUUID()}`;
    const smallData = Buffer.from("tiny-png").toString("base64");
    await store.ensureRun({
      ...imageInput,
      runId: smallRunId,
      messages: [{ id: "message-small", role: "user", content: [{ type: "text", text: "and this?" }, { type: "image", source: { type: "data", mimeType: "image/png", value: smallData } }] }],
    });
    await sql`update agent_runtime.runs set status = 'completed', completed_at = now() where id = ${smallRunId}`;
    await store.releaseFinishedRun(smallRunId);
    const small = await store.getRun(smallRunId);
    assert.ok(small.released_at);
    assert.equal(JSON.stringify(small.input).includes(smallData), false, "a small image's data is released");

    // A failed image run whose data was released is not retried without it.
    const failedImageRunId = `run_${randomUUID()}`;
    await store.ensureRun({ ...imageInput, runId: failedImageRunId });
    await sql`update agent_runtime.runs set status = 'failed', completed_at = now() where id = ${failedImageRunId}`;
    await store.compactFinishedRuns();
    await assert.rejects(store.retry(failedImageRunId), (error) => error.code === "input_released");
  }

  const orphanedThreadId = `thread_${randomUUID()}`;
  const orphanedRunId = `run_${randomUUID()}`;
  await store.ensureRun({ ...input, runId: orphanedRunId, threadId: orphanedThreadId });
  await sql`update agent_runtime.runs set status = 'completed', completed_at = now() - interval '31 days' where id = ${orphanedRunId}`;
  await sql`
    insert into agent_runtime.checkpoints (thread_id, checkpoint_ns, checkpoint_id, checkpoint, metadata)
    values (${orphanedRunId}, '', 'checkpoint-orphaned', ${sql.json({ v: 1 })}, ${sql.json({})})
  `;

  const sharedThreadId = `thread_${randomUUID()}`;
  const expiredSharedRunId = `run_${randomUUID()}`;
  const retainedSharedRunId = `run_${randomUUID()}`;
  await store.ensureRun({ ...input, runId: expiredSharedRunId, threadId: sharedThreadId });
  await store.ensureRun({ ...input, runId: retainedSharedRunId, threadId: sharedThreadId });
  await sql`update agent_runtime.runs set status = 'completed', completed_at = now() - interval '31 days' where id = ${expiredSharedRunId}`;
  await sql`
    insert into agent_runtime.checkpoints (thread_id, checkpoint_ns, checkpoint_id, checkpoint, metadata)
    values (${retainedSharedRunId}, '', 'checkpoint-retained', ${sql.json({ v: 1 })}, ${sql.json({})})
  `;

  assert.ok((await store.prune(30)) >= 2);
  assert.equal(await store.getRun(orphanedRunId), null);
  assert.equal(await store.getRun(expiredSharedRunId), null);
  assert.notEqual(await store.getRun(retainedSharedRunId), null);
  assert.equal((await sql`select count(*)::int as count from agent_runtime.checkpoints where thread_id = ${orphanedRunId}`)[0].count, 0, "a pruned run's checkpoints go with it");
  assert.equal((await sql`select count(*)::int as count from agent_runtime.checkpoints where thread_id = ${retainedSharedRunId}`)[0].count, 1);
  process.stdout.write("[runtime-store.db] ALL CHECKS PASSED\n");
} finally {
  await sql.end({ timeout: 5 });
  await store.close();
  await checkpointer.end();
}
