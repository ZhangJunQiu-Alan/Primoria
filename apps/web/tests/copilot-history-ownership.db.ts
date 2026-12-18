#!/usr/bin/env tsx
// Chat history ids come from the browser. A learner who sends another
// learner's thread or message id must not overwrite (or read) that history,
// and a reconnect still restores the owner's own conversation.
import { finish, ok, resetTestDb, seedUser, setupTestDb, skipWithoutTestDb, teardownTestDb } from "./helpers/test-db";

const NAME = "copilot-history-ownership.db";

async function main() {
  if (skipWithoutTestDb(NAME)) return;
  const sql = await setupTestDb();
  const repo = await import("../src/lib/copilot/thread-repository");
  const { loadThreadSnapshot } = await import("../src/lib/copilot/thread-snapshot");

  try {
    await resetTestDb(sql);
    await seedUser(sql, "hist_owner");
    await seedUser(sql, "hist_other");
    const now = Date.now();

    await repo.upsertCopilotMessage("hist_owner", "thread_shared", { id: "msg_shared", role: "user", content: "owner's question" });
    await repo.upsertCopilotMessage("hist_owner", "thread_shared", { id: "msg_reply", role: "assistant", content: "owner's answer" });

    // Same thread id from another learner: refused, nothing changes.
    let threadConflict = false;
    try {
      await repo.upsertCopilotThread("hist_other", { id: "thread_shared", title: "hijacked", messageCount: 0, createdAt: now, updatedAt: now });
    } catch (error) {
      threadConflict = error instanceof repo.CopilotHistoryConflictError;
    }
    ok(threadConflict, "another learner's thread id is refused");
    const [thread] = await sql`select owner_id, title from copilot_chat_threads where id = 'thread_shared'`;
    ok(thread.owner_id === "hist_owner" && thread.title !== "hijacked", "the thread keeps its owner and title");

    // Same message id from another learner (own thread): refused.
    let messageConflict = false;
    try {
      await repo.upsertCopilotMessage("hist_other", "thread_other", { id: "msg_shared", role: "user", content: "overwrite attempt" });
    } catch (error) {
      messageConflict = error instanceof repo.CopilotHistoryConflictError;
    }
    ok(messageConflict, "another learner's message id is refused");
    const [message] = await sql`select owner_id, thread_id, content from copilot_chat_messages where id = 'msg_shared'`;
    ok(message.owner_id === "hist_owner" && message.content === "owner's question", "the message keeps its owner and content");
    const [otherThread] = await sql`select count(*)::int as n from copilot_chat_threads where id = 'thread_other'`;
    ok(otherThread.n === 0, "a refused message leaves no half-written thread");

    // Same message id moved to another of the owner's threads: refused too.
    let movedConflict = false;
    try {
      await repo.upsertCopilotMessage("hist_owner", "thread_second", { id: "msg_shared", role: "user", content: "moved" });
    } catch (error) {
      movedConflict = error instanceof repo.CopilotHistoryConflictError;
    }
    ok(movedConflict, "a message id cannot move to another thread");

    // The owner's own edits still apply, and text Postgres rejects is cleaned.
    await repo.upsertCopilotMessage("hist_owner", "thread_shared", { id: "msg_reply", role: "assistant", content: "edited\u0000 answer", metadata: { note: "\ud83d" } });
    const [edited] = await sql`select content from copilot_chat_messages where id = 'msg_reply'`;
    ok(edited.content === "edited answer", "the owner's update applies, without NUL characters");

    const snapshot = await loadThreadSnapshot("hist_owner", "thread_shared");
    ok(snapshot.map((entry) => entry.id).join(",") === "msg_shared,msg_reply", "reconnect restores the owner's own conversation");
    ok((await loadThreadSnapshot("hist_other", "thread_shared")).length === 0, "another learner restores nothing from it");
  } finally {
    await teardownTestDb(sql);
  }
  finish(NAME);
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
