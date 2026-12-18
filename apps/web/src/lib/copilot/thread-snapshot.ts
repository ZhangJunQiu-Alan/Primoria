import { randomUUID } from "node:crypto";
import { snapshotMessages } from "@primoria/agent/runtime/inline";
import { restoreInteractiveHistory } from "@/lib/interactive/chat-history";
import { listCopilotMessages } from "@/lib/copilot/thread-repository";

// What a reconnecting chat sees: the learner's saved conversation for the
// thread, in the shape the chat restores it in. It comes from the database,
// so any instance can serve it. Stored rows are not trusted to be well formed:
// a malformed one is dropped rather than failing the whole snapshot.
export async function loadThreadSnapshot(ownerId: string, threadId: string, list = listCopilotMessages) {
  const stored = await list(ownerId, threadId);
  return snapshotMessages(restoreInteractiveHistory(stored));
}

export function threadSnapshotEvents(threadId: string, messages: readonly unknown[]) {
  if (messages.length === 0) return [];
  const runId = `restore-${randomUUID()}`;
  return [
    { type: "RUN_STARTED", threadId, runId },
    { type: "MESSAGES_SNAPSHOT", messages },
    { type: "RUN_FINISHED", threadId, runId },
  ];
}
