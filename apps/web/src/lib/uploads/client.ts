import { UPLOAD_PART_BYTES, uploadPartCount, type UploadReference } from "./limits";

function newUploadId(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(18));
  return Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("");
}

async function errorText(response: Response): Promise<string> {
  const body = (await response.json().catch(() => ({}))) as { error?: unknown };
  return typeof body.error === "string" ? body.error : response.statusText || `HTTP ${response.status}`;
}

/** Send a file to the server in parts that each fit a serverless request body.
 * Resolves with the reference a consuming endpoint takes. */
export async function uploadInParts(file: Blob, { signal }: { signal?: AbortSignal } = {}): Promise<UploadReference> {
  const uploadId = newUploadId();
  const partCount = uploadPartCount(file.size);
  for (let index = 0; index < partCount; index += 1) {
    const part = file.slice(index * UPLOAD_PART_BYTES, (index + 1) * UPLOAD_PART_BYTES);
    let response: Response | undefined;
    // One retry per part: a dropped connection should not lose the upload.
    for (let attempt = 0; attempt < 2; attempt += 1) {
      try {
        response = await fetch(`/api/uploads/${uploadId}/parts/${index}`, {
          method: "PUT",
          headers: { "content-type": "application/octet-stream" },
          body: part,
          signal,
        });
        if (response.ok || response.status < 500) break;
      } catch (error) {
        if (signal?.aborted || attempt === 1) throw error;
      }
    }
    if (!response?.ok) throw new Error(response ? await errorText(response) : "Upload failed.");
  }
  return { uploadId, partCount };
}
