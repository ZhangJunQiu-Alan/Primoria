// Shared by the browser and the server: browser uploads are sent in parts that
// each fit a serverless request body (Vercel caps it at 4.5 MB).

/** Largest part, in bytes. */
export const UPLOAD_PART_BYTES = 4_000_000;
/** Largest whole upload, in bytes (the chat attachment cap is the largest user). */
export const MAX_UPLOAD_BYTES = 20 * 1024 * 1024;
export const MAX_UPLOAD_PARTS = Math.ceil(MAX_UPLOAD_BYTES / UPLOAD_PART_BYTES);
/** Unfinished upload bytes one account may hold at once (all its uploads). */
export const MAX_PENDING_UPLOAD_BYTES = 2 * MAX_UPLOAD_BYTES;

const UPLOAD_ID_PATTERN = /^[A-Za-z0-9_-]{16,64}$/;

export function isUploadId(value: unknown): value is string {
  return typeof value === "string" && UPLOAD_ID_PATTERN.test(value);
}

export function uploadPartCount(byteLength: number): number {
  return Math.max(1, Math.ceil(byteLength / UPLOAD_PART_BYTES));
}

/** A finished part upload, as consumers receive it in a JSON body. */
export type UploadReference = { uploadId: string; partCount: number };

export function isUploadReference(value: unknown): value is UploadReference {
  if (!value || typeof value !== "object") return false;
  const { uploadId, partCount } = value as { uploadId?: unknown; partCount?: unknown };
  return isUploadId(uploadId) && Number.isInteger(partCount) && (partCount as number) >= 1 && (partCount as number) <= MAX_UPLOAD_PARTS;
}
