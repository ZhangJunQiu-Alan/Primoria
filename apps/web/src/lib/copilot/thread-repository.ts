import { and, asc, desc, eq } from "drizzle-orm";
import { getDb, hasDatabaseUrl, type DbOrTx } from "../db/client";
import { storableJson, storableString } from "../db/storable";
import { copilotChatMessages, copilotChatThreads } from "../db/schema";
import type { CopilotThreadSummary } from "@/lib/copilot-thread-history";

export type CopilotStoredMessage = {
  id: string;
  threadId: string;
  role: string;
  content: string;
  metadata?: unknown;
  createdAt: number;
};

export async function listCopilotThreads(ownerId: string): Promise<CopilotThreadSummary[]> {
  if (!hasDatabaseUrl()) return [];
  const rows = await getDb()
    .select()
    .from(copilotChatThreads)
    .where(eq(copilotChatThreads.ownerId, ownerId))
    .orderBy(desc(copilotChatThreads.updatedAt));
  return rows.map((row) => ({
    id: row.id,
    title: row.title,
    preview: row.preview ?? undefined,
    messageCount: row.messageCount,
    createdAt: row.createdAt.getTime(),
    updatedAt: row.updatedAt.getTime(),
  }));
}

/** A thread or message id that belongs to another learner (ids come from
 * the browser): nothing is written over it. */
export class CopilotHistoryConflictError extends Error {
  constructor(what: "thread" | "message") {
    super(`This ${what} id is already in use.`);
    this.name = "CopilotHistoryConflictError";
  }
}

export async function upsertCopilotThread(ownerId: string, summary: CopilotThreadSummary, executor: DbOrTx = getDb()) {
  if (!hasDatabaseUrl()) return;
  const createdAt = new Date(summary.createdAt);
  const updatedAt = new Date(summary.updatedAt);
  const title = storableString(summary.title || "New tutor chat");
  const preview = summary.preview === undefined ? null : storableString(summary.preview);
  const rows = await executor
    .insert(copilotChatThreads)
    .values({
      id: summary.id,
      ownerId,
      title,
      preview,
      messageCount: summary.messageCount ?? 0,
      createdAt,
      updatedAt,
    })
    .onConflictDoUpdate({
      target: copilotChatThreads.id,
      set: {
        title,
        preview,
        messageCount: summary.messageCount ?? 0,
        updatedAt,
      },
      // Only the learner's own thread is updated.
      setWhere: eq(copilotChatThreads.ownerId, ownerId),
    })
    .returning({ id: copilotChatThreads.id });
  if (!rows[0]) throw new CopilotHistoryConflictError("thread");
}

export async function listCopilotMessages(ownerId: string, threadId: string): Promise<CopilotStoredMessage[]> {
  if (!hasDatabaseUrl()) return [];
  const thread = await getDb()
    .select({ id: copilotChatThreads.id })
    .from(copilotChatThreads)
    .where(and(eq(copilotChatThreads.id, threadId), eq(copilotChatThreads.ownerId, ownerId)))
    .limit(1);
  if (!thread[0]) return [];
  const rows = await getDb()
    .select()
    .from(copilotChatMessages)
    .where(and(eq(copilotChatMessages.threadId, threadId), eq(copilotChatMessages.ownerId, ownerId)))
    .orderBy(asc(copilotChatMessages.createdAt));
  return rows.map((row) => ({
    id: row.id,
    threadId: row.threadId,
    role: row.role,
    content: row.content,
    metadata: row.metadata ?? undefined,
    createdAt: row.createdAt.getTime(),
  }));
}

export async function upsertCopilotMessage(
  ownerId: string,
  threadId: string,
  message: { id: string; role: string; content: string; metadata?: unknown; createdAt?: number },
) {
  if (!hasDatabaseUrl()) return;
  const now = Date.now();
  const content = storableString(message.content);
  const metadata = message.metadata === undefined ? null : storableJson(message.metadata);
  await getDb().transaction(async (tx) => {
    await upsertCopilotThread(ownerId, {
      id: threadId,
      title: message.role === "user" ? content.slice(0, 48) || "New tutor chat" : "New tutor chat",
      preview: content.slice(0, 90),
      messageCount: 0,
      createdAt: now,
      updatedAt: now,
    }, tx);
    const rows = await tx
      .insert(copilotChatMessages)
      .values({
        id: message.id,
        threadId,
        ownerId,
        role: message.role,
        content,
        metadata,
        createdAt: new Date(message.createdAt ?? now),
      })
      .onConflictDoUpdate({
        target: copilotChatMessages.id,
        set: {
          role: message.role,
          content,
          metadata,
        },
        // Only the learner's own message, in this thread, is updated.
        setWhere: and(eq(copilotChatMessages.ownerId, ownerId), eq(copilotChatMessages.threadId, threadId)),
      })
      .returning({ id: copilotChatMessages.id });
    if (!rows[0]) throw new CopilotHistoryConflictError("message");
  });
}
