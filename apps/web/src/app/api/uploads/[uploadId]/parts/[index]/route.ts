import { NextResponse } from "next/server";

import { requireConfiguredAuthUser } from "@/lib/auth/guard";
import { isUploadId, UPLOAD_PART_BYTES } from "@/lib/uploads/limits";
import { putUploadPart, UploadError } from "@/lib/uploads/parts";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const STATUS: Record<UploadError["code"], number> = {
  part_too_large: 413,
  upload_too_large: 413,
  too_many_parts: 400,
  upload_incomplete: 409,
  empty_part: 400,
  too_many_uploads: 429,
};

// One part of a browser upload (raw bytes). See lib/uploads.
export async function PUT(request: Request, context: { params: Promise<{ uploadId: string; index: string }> }) {
  const { denied, user } = await requireConfiguredAuthUser("uploads");
  if (denied || !user) return denied ?? NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  const { uploadId, index } = await context.params;
  const partIndex = Number(index);
  if (!isUploadId(uploadId) || !/^\d{1,2}$/.test(index)) {
    return NextResponse.json({ error: "Invalid upload part.", code: "invalid_part" }, { status: 400 });
  }
  if (Number(request.headers.get("content-length") ?? "0") > UPLOAD_PART_BYTES) {
    return NextResponse.json({ error: "Upload part is too large.", code: "part_too_large" }, { status: 413 });
  }
  try {
    const bytes = new Uint8Array(await request.arrayBuffer());
    await putUploadPart(user.id, uploadId, partIndex, bytes);
    return NextResponse.json({ ok: true });
  } catch (error) {
    if (error instanceof UploadError) return NextResponse.json({ error: error.message, code: error.code }, { status: STATUS[error.code] });
    console.error("[uploads] part failed", error instanceof Error ? error.message : error);
    return NextResponse.json({ error: "Upload failed. Please retry." }, { status: 503 });
  }
}
