import { randomBytes } from "node:crypto";
import { and, eq, inArray, lt, sql } from "drizzle-orm";

import { getDb } from "../db/client";
import { chatAttachments } from "../db/schema";
import { chatAttachmentUrl, isChatAttachmentId } from "./url";

export { chatAttachmentIdFromUrl, chatAttachmentUrl, isChatAttachmentId } from "./url";

/** Attachment bytes one account may keep (older ones are pruned). */
export const MAX_CHAT_ATTACHMENT_BYTES_PER_OWNER = 100 * 1024 * 1024;

export class ChatAttachmentQuotaError extends Error {
  readonly code = "attachment_quota";
  constructor() {
    super(`Attachment storage is full. Attachments are removed ${CHAT_ATTACHMENT_RETENTION_DAYS} days after upload.`);
    this.name = "ChatAttachmentQuotaError";
  }
}

/** Attachments only need to outlive the conversation that sent them: restored
 * threads keep the message text, not the files. */
export const CHAT_ATTACHMENT_RETENTION_DAYS = 14;

export type ChatAttachmentInfo = { id: string; fileName: string; mimeType: string; byteLength: number };
export type StoredChatAttachment = ChatAttachmentInfo & { bytes: Buffer };

export async function insertChatAttachment(
  ownerId: string,
  input: { fileName: string; mimeType: string; bytes: Uint8Array },
): Promise<{ id: string; url: string }> {
  const id = `catt_${randomBytes(18).toString("base64url")}`;
  await getDb().transaction(async (tx) => {
    await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended(${`primoria:chat-attachments:${ownerId}`}, 0))`);
    const [{ total }] = await tx
      .select({ total: sql<string>`coalesce(sum(${chatAttachments.byteLength}), 0)::text` })
      .from(chatAttachments)
      .where(eq(chatAttachments.ownerId, ownerId));
    if (Number(total) + input.bytes.byteLength > MAX_CHAT_ATTACHMENT_BYTES_PER_OWNER) throw new ChatAttachmentQuotaError();
    await tx.insert(chatAttachments).values({
      id,
      ownerId,
      fileName: input.fileName,
      mimeType: input.mimeType,
      byteLength: input.bytes.byteLength,
      bytes: Buffer.from(input.bytes.buffer, input.bytes.byteOffset, input.bytes.byteLength),
    });
  });
  return { id, url: chatAttachmentUrl(id) };
}

export async function getChatAttachment(ownerId: string, id: string): Promise<StoredChatAttachment | null> {
  if (!isChatAttachmentId(id)) return null;
  const [row] = await getDb()
    .select({
      id: chatAttachments.id,
      fileName: chatAttachments.fileName,
      mimeType: chatAttachments.mimeType,
      byteLength: chatAttachments.byteLength,
      bytes: chatAttachments.bytes,
    })
    .from(chatAttachments)
    .where(and(eq(chatAttachments.ownerId, ownerId), eq(chatAttachments.id, id)))
    .limit(1);
  return row ?? null;
}

/** Name, type and size of several attachments of one owner, without bytes. */
export async function getChatAttachmentInfo(ownerId: string, ids: string[]): Promise<Map<string, ChatAttachmentInfo>> {
  const valid = [...new Set(ids.filter(isChatAttachmentId))];
  if (valid.length === 0) return new Map();
  const rows = await getDb()
    .select({
      id: chatAttachments.id,
      fileName: chatAttachments.fileName,
      mimeType: chatAttachments.mimeType,
      byteLength: chatAttachments.byteLength,
    })
    .from(chatAttachments)
    .where(and(eq(chatAttachments.ownerId, ownerId), inArray(chatAttachments.id, valid)));
  return new Map(rows.map((row) => [row.id, row]));
}

/** Load several attachments of one owner at once; unknown ids are absent. */
export async function getChatAttachments(ownerId: string, ids: string[]): Promise<Map<string, StoredChatAttachment>> {
  const valid = [...new Set(ids.filter(isChatAttachmentId))];
  if (valid.length === 0) return new Map();
  const rows = await getDb()
    .select({
      id: chatAttachments.id,
      fileName: chatAttachments.fileName,
      mimeType: chatAttachments.mimeType,
      byteLength: chatAttachments.byteLength,
      bytes: chatAttachments.bytes,
    })
    .from(chatAttachments)
    .where(and(eq(chatAttachments.ownerId, ownerId), inArray(chatAttachments.id, valid)));
  return new Map(rows.map((row) => [row.id, row]));
}

export async function pruneChatAttachments(retentionDays = CHAT_ATTACHMENT_RETENTION_DAYS): Promise<number> {
  const rows = await getDb()
    .delete(chatAttachments)
    .where(lt(chatAttachments.createdAt, sql`now() - make_interval(days => ${retentionDays})`))
    .returning({ id: chatAttachments.id });
  return rows.length;
}
