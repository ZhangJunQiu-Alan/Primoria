import { and, asc, eq, lt, sql } from "drizzle-orm";

import { getDb } from "../db/client";
import { uploadParts } from "../db/schema";
import { MAX_PENDING_UPLOAD_BYTES, MAX_UPLOAD_BYTES, MAX_UPLOAD_PARTS, UPLOAD_PART_BYTES, type UploadReference } from "./limits";

export type UploadErrorCode = "part_too_large" | "too_many_parts" | "upload_too_large" | "upload_incomplete" | "empty_part" | "too_many_uploads";

export class UploadError extends Error {
  constructor(
    readonly code: UploadErrorCode,
    message: string,
  ) {
    super(message);
    this.name = "UploadError";
  }
}

/** Store one part of an upload (idempotent: a retried part replaces itself). */
export async function putUploadPart(ownerId: string, uploadId: string, partIndex: number, bytes: Uint8Array): Promise<void> {
  if (bytes.byteLength === 0) throw new UploadError("empty_part", "Upload part is empty.");
  if (bytes.byteLength > UPLOAD_PART_BYTES) throw new UploadError("part_too_large", "Upload part is too large.");
  if (!Number.isInteger(partIndex) || partIndex < 0 || partIndex >= MAX_UPLOAD_PARTS) {
    throw new UploadError("too_many_parts", "Too many upload parts.");
  }
  await getDb().transaction(async (tx) => {
    // Serialize one account's part writes so the size checks below see them all.
    await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended(${`primoria:upload:${ownerId}`}, 0))`);
    const [sizes] = await tx
      .select({
        upload: sql<string>`coalesce(sum(octet_length(${uploadParts.bytes})) filter (where ${uploadParts.uploadId} = ${uploadId}), 0)::text`,
        pending: sql<string>`coalesce(sum(octet_length(${uploadParts.bytes})), 0)::text`,
      })
      .from(uploadParts)
      .where(and(eq(uploadParts.ownerId, ownerId), sql`not (${uploadParts.uploadId} = ${uploadId} and ${uploadParts.partIndex} = ${partIndex})`));
    if (Number(sizes.upload) + bytes.byteLength > MAX_UPLOAD_BYTES) throw new UploadError("upload_too_large", "Upload is too large.");
    if (Number(sizes.pending) + bytes.byteLength > MAX_PENDING_UPLOAD_BYTES) {
      throw new UploadError("too_many_uploads", "Too many uploads in progress. Wait for one to finish and retry.");
    }
    await tx
      .insert(uploadParts)
      .values({ ownerId, uploadId, partIndex, bytes: Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength) })
      .onConflictDoUpdate({
        target: [uploadParts.ownerId, uploadParts.uploadId, uploadParts.partIndex],
        set: { bytes: sql`excluded.bytes`, createdAt: sql`now()` },
      });
  });
}

/** Reassemble a finished upload and delete its parts. Throws when a part is
 * missing; the parts then stay for a retry (maintenance removes them later). */
export async function takeUpload(ownerId: string, reference: UploadReference): Promise<Uint8Array> {
  return getDb().transaction(async (tx) => {
    const rows = await tx
      .select({ partIndex: uploadParts.partIndex, bytes: uploadParts.bytes })
      .from(uploadParts)
      .where(and(eq(uploadParts.ownerId, ownerId), eq(uploadParts.uploadId, reference.uploadId)))
      .orderBy(asc(uploadParts.partIndex))
      .for("update");
    if (rows.length !== reference.partCount || rows.some((row, index) => row.partIndex !== index)) {
      throw new UploadError("upload_incomplete", "The upload is incomplete. Please retry.");
    }
    const bytes = Buffer.concat(rows.map((row) => row.bytes));
    await tx.delete(uploadParts).where(and(eq(uploadParts.ownerId, ownerId), eq(uploadParts.uploadId, reference.uploadId)));
    return new Uint8Array(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  });
}

/** Delete parts of uploads nobody finished. Returns how many rows went. */
export async function pruneStaleUploadParts(olderThanMinutes = 60): Promise<number> {
  const rows = await getDb()
    .delete(uploadParts)
    .where(lt(uploadParts.createdAt, sql`now() - make_interval(mins => ${olderThanMinutes})`))
    .returning({ uploadId: uploadParts.uploadId });
  return rows.length;
}
