import { NextResponse } from "next/server";

import { requireConfiguredAuthUser } from "@/lib/auth/guard";
import { getChatAttachment } from "@/lib/chat-attachments/store";
import { byteStream } from "@/lib/http/byte-stream";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const INLINE_TYPES = new Set(["image/png", "image/jpeg", "image/webp", "application/pdf", "text/plain", "text/markdown"]);

// The owner's own attachment bytes, for the chat UI's previews.
export async function GET(_request: Request, context: { params: Promise<{ id: string }> }) {
  const { denied, user } = await requireConfiguredAuthUser("chat-attachments");
  if (denied || !user) return denied ?? NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  const { id } = await context.params;
  const attachment = await getChatAttachment(user.id, id);
  if (!attachment) return NextResponse.json({ error: "Not found" }, { status: 404 });
  const disposition = INLINE_TYPES.has(attachment.mimeType) ? "inline" : "attachment";
  return new Response(byteStream(new Uint8Array(attachment.bytes)), {
    headers: {
      "Content-Type": attachment.mimeType.startsWith("text/") ? `${attachment.mimeType}; charset=utf-8` : attachment.mimeType,
      "Content-Disposition": `${disposition}; filename*=UTF-8''${encodeURIComponent(attachment.fileName)}`,
      // Never kept by the browser: a cached copy would outlive sign-out and
      // could be shown to the next account on a shared browser unchecked.
      "Cache-Control": "private, no-store",
      "X-Content-Type-Options": "nosniff",
      "Content-Security-Policy": "default-src 'none'; img-src 'self'; style-src 'unsafe-inline'; sandbox",
    },
  });
}
