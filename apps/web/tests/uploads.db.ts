#!/usr/bin/env tsx
// Part uploads (browser files sent in pieces under the function body limit)
// and the chat attachments built from them.
import { finish, ok, resetTestDb, seedUser, setupTestDb, skipWithoutTestDb, teardownTestDb } from "./helpers/test-db";

const NAME = "uploads.db";

async function main() {
  if (skipWithoutTestDb(NAME)) return;
  const sql = await setupTestDb();
  const parts = await import("../src/lib/uploads/parts");
  const limits = await import("../src/lib/uploads/limits");
  const attachments = await import("../src/lib/chat-attachments/store");

  try {
    await resetTestDb(sql);
    await seedUser(sql, "up_owner");
    await seedUser(sql, "up_other");

    const uploadId = "upload_aaaaaaaaaaaaaaaa";
    const first = new Uint8Array(limits.UPLOAD_PART_BYTES).fill(1);
    const second = new Uint8Array([2, 3, 4]);

    // Parts arrive in any order and a retried part replaces itself.
    await parts.putUploadPart("up_owner", uploadId, 1, second);
    await parts.putUploadPart("up_owner", uploadId, 0, new Uint8Array([9]));
    await parts.putUploadPart("up_owner", uploadId, 0, first);

    let rejected = await parts.takeUpload("up_owner", { uploadId, partCount: 3 }).then(() => null, (error: unknown) => error);
    ok(rejected instanceof parts.UploadError && rejected.code === "upload_incomplete", "a missing part is reported, not assembled");
    rejected = await parts.takeUpload("up_other", { uploadId, partCount: 2 }).then(() => null, (error: unknown) => error);
    ok(rejected instanceof parts.UploadError, "another owner cannot take the upload");

    const bytes = await parts.takeUpload("up_owner", { uploadId, partCount: 2 });
    ok(bytes.byteLength === limits.UPLOAD_PART_BYTES + 3, "parts are reassembled in order");
    ok(bytes[0] === 1 && bytes[bytes.byteLength - 3] === 2 && bytes[bytes.byteLength - 1] === 4, "bytes keep their order");
    const [left] = await sql`select count(*)::int as n from upload_parts where upload_id = ${uploadId}`;
    ok(left.n === 0, "taking an upload deletes its parts");

    rejected = await parts.putUploadPart("up_owner", "upload_bbbbbbbbbbbbbbbb", 0, new Uint8Array(limits.UPLOAD_PART_BYTES + 1)).then(() => null, (e: unknown) => e);
    ok(rejected instanceof parts.UploadError && rejected.code === "part_too_large", "an oversized part is refused");
    rejected = await parts.putUploadPart("up_owner", "upload_bbbbbbbbbbbbbbbb", limits.MAX_UPLOAD_PARTS, new Uint8Array([1])).then(() => null, (e: unknown) => e);
    ok(rejected instanceof parts.UploadError && rejected.code === "too_many_parts", "a part past the last allowed index is refused");

    // The whole upload is capped, whatever the part sizes.
    const big = "upload_cccccccccccccccc";
    const full = new Uint8Array(limits.UPLOAD_PART_BYTES);
    let index = 0;
    let capped: unknown = null;
    while (index < limits.MAX_UPLOAD_PARTS) {
      capped = await parts.putUploadPart("up_owner", big, index, full).then(() => null, (e: unknown) => e);
      if (capped) break;
      index += 1;
    }
    ok(capped instanceof parts.UploadError && capped.code === "upload_too_large", "an upload over the total cap is refused");

    // One account's unfinished uploads are capped together.
    const otherUpload = "upload_dddddddddddddddd";
    let pendingCapped: unknown = null;
    for (let part = 0; part < limits.MAX_UPLOAD_PARTS && !pendingCapped; part += 1) {
      pendingCapped = await parts.putUploadPart("up_owner", otherUpload, part, full).then(() => null, (e: unknown) => e);
    }
    const third = await parts.putUploadPart("up_owner", "upload_eeeeeeeeeeeeeeee", 0, full).then(() => null, (e: unknown) => e);
    ok(third instanceof parts.UploadError && third.code === "too_many_uploads", "an account's unfinished uploads are capped");
    ok((await parts.putUploadPart("up_other", "upload_eeeeeeeeeeeeeeee", 0, full).then(() => "ok")) === "ok", "the cap is per account");
    await sql`delete from upload_parts where upload_id in (${otherUpload}, 'upload_eeeeeeeeeeeeeeee')`;

    await sql`update upload_parts set created_at = now() - interval '2 hours' where upload_id = ${big}`;
    const pruned = await parts.pruneStaleUploadParts(60);
    ok(pruned === index, "stale parts are pruned");

    // Chat attachments are private to their owner.
    const created = await attachments.insertChatAttachment("up_owner", { fileName: "notes.md", mimeType: "text/markdown", bytes: new TextEncoder().encode("hello") });
    ok(created.url === `/api/chat-attachments/${created.id}`, "an attachment is referenced by its URL");
    ok((await attachments.getChatAttachment("up_owner", created.id))?.bytes.toString("utf8") === "hello", "the owner reads it back");
    ok((await attachments.getChatAttachment("up_other", created.id)) === null, "another owner cannot read it");
    const many = await attachments.getChatAttachments("up_other", [created.id]);
    ok(many.size === 0, "batch loads are owner-scoped too");
    ok((await attachments.getChatAttachments("up_owner", [created.id, "catt_not-a-real-id-xxxxxxxxxxx", "nope"])).size === 1, "unknown ids are absent");

    await sql`update chat_attachments set byte_length = ${attachments.MAX_CHAT_ATTACHMENT_BYTES_PER_OWNER} where id = ${created.id}`;
    const quota = await attachments.insertChatAttachment("up_owner", { fileName: "more.md", mimeType: "text/markdown", bytes: new Uint8Array([1]) }).then(() => null, (e: unknown) => e);
    ok(quota instanceof attachments.ChatAttachmentQuotaError, "an account's attachment storage is capped");

    await sql`update chat_attachments set created_at = now() - interval '30 days' where id = ${created.id}`;
    ok((await attachments.pruneChatAttachments(14)) === 1, "old attachments are pruned");

    await resetTestDb(sql);
  } finally {
    await teardownTestDb(sql);
  }
  finish(NAME);
}

main().catch((error) => {
  process.stderr.write(`${error instanceof Error ? error.stack : String(error)}\n`);
  process.exit(1);
});
