import { uploadInParts } from "../uploads/client";

/** Upload a chat attachment; resolves with the URL a message part references. */
export async function uploadChatAttachment(file: File): Promise<{ url: string; mimeType: string }> {
  const upload = await uploadInParts(file);
  const response = await fetch("/api/chat-attachments", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ upload, fileName: file.name, mimeType: file.type }),
  });
  const body = (await response.json().catch(() => ({}))) as { url?: unknown; mimeType?: unknown; error?: unknown };
  if (!response.ok || typeof body.url !== "string") {
    throw new Error(typeof body.error === "string" ? body.error : `Could not upload "${file.name}".`);
  }
  return { url: body.url, mimeType: typeof body.mimeType === "string" ? body.mimeType : file.type };
}
