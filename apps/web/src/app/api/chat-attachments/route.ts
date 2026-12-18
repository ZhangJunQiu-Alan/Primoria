import { NextResponse } from "next/server";

import { requireConfiguredAuthUser } from "@/lib/auth/guard";
import { ACCEPTED_ATTACHMENT_TYPES, MAX_ATTACHMENT_BYTES } from "@/lib/ai/attachments";
import { ChatAttachmentQuotaError, insertChatAttachment } from "@/lib/chat-attachments/store";
import { isUploadReference } from "@/lib/uploads/limits";
import { takeUpload, UploadError } from "@/lib/uploads/parts";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const ACCEPTED = new Set<string>(ACCEPTED_ATTACHMENT_TYPES);

function mimeTypeFor(fileName: string, declared: string): string {
  if (ACCEPTED.has(declared)) return declared;
  const extension = fileName.toLowerCase().match(/\.([a-z0-9]+)$/)?.[1] ?? "";
  if (extension === "md" || extension === "markdown") return "text/markdown";
  if (extension === "txt") return "text/plain";
  if (extension === "pdf") return "application/pdf";
  if (extension === "docx") return "application/vnd.openxmlformats-officedocument.wordprocessingml.document";
  return declared;
}

// Turn a finished part upload into a chat attachment. The chat message then
// carries only the returned URL.
export async function POST(request: Request) {
  const { denied, user } = await requireConfiguredAuthUser("chat-attachments");
  if (denied || !user) return denied ?? NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  const body = (await request.json().catch(() => null)) as { upload?: unknown; fileName?: unknown; mimeType?: unknown } | null;
  if (!body || !isUploadReference(body.upload) || typeof body.fileName !== "string" || typeof body.mimeType !== "string") {
    return NextResponse.json({ error: "Expected an upload, a file name and a type.", code: "invalid_request" }, { status: 400 });
  }
  const fileName = body.fileName.trim().slice(0, 200) || "attachment";
  const mimeType = mimeTypeFor(fileName, body.mimeType);
  if (!ACCEPTED.has(mimeType)) {
    return NextResponse.json({ error: `"${fileName}" is not a supported attachment type.`, code: "unsupported_type" }, { status: 415 });
  }
  try {
    const bytes = await takeUpload(user.id, body.upload);
    if (bytes.byteLength > MAX_ATTACHMENT_BYTES) {
      return NextResponse.json({ error: `"${fileName}" is larger than the 10 MB attachment limit.`, code: "file_too_large" }, { status: 413 });
    }
    const attachment = await insertChatAttachment(user.id, { fileName, mimeType, bytes });
    return NextResponse.json({ ...attachment, mimeType, fileName }, { status: 201 });
  } catch (error) {
    if (error instanceof UploadError) return NextResponse.json({ error: error.message, code: error.code }, { status: 409 });
    if (error instanceof ChatAttachmentQuotaError) return NextResponse.json({ error: error.message, code: error.code }, { status: 429 });
    console.error("[chat-attachments] create failed", error instanceof Error ? error.message : error);
    return NextResponse.json({ error: "Attachment upload failed. Please retry." }, { status: 503 });
  }
}
