import { NextResponse } from "next/server";
import { z } from "zod";
import { saveCodeBlockSource, updateBlock } from "@/lib/courses/store";
import { requireAuthUser } from "@/lib/auth/guard";
import { CourseEditConflictError } from "@/lib/courses/errors";
import type { MindMapBlock, MindMapNode } from "@/lib/courses/types";

const PatchSchema = z.discriminatedUnion("type", [
  z.object({ type: z.literal("mind_map"), root: z.unknown() }),
  z.object({ type: z.literal("code"), code: z.string() }),
]);

export async function PATCH(
  request: Request,
  context: { params: Promise<{ id: string; blockId: string }> },
) {
  const { id: courseId, blockId } = await context.params;

  // When auth is enabled, an expired/absent session must read as 401, not as a
  // 404 from the owner-scoped course lookup below. No-op when auth is disabled.
  const { denied, user } = await requireAuthUser();
  if (denied) return denied;

  const body = PatchSchema.parse(await request.json());
  const ownerId = user?.id ?? null;

  try {
    return await applyPatch(courseId, blockId, body, ownerId);
  } catch (error) {
    if (error instanceof CourseEditConflictError) {
      return NextResponse.json({ error: error.message, code: error.code, reason: error.reason }, { status: 409 });
    }
    throw error;
  }
}

async function applyPatch(courseId: string, blockId: string, body: z.infer<typeof PatchSchema>, ownerId: string | null) {
  if (body.type === "code") {
    // Single-read read-modify-write (preserves other fields, backfills originalCode).
    const result = await saveCodeBlockSource(courseId, blockId, body.code, ownerId);
    if (!result.ok) {
      return result.reason === "not_code"
        ? NextResponse.json({ error: "Block is not a code block" }, { status: 400 })
        : NextResponse.json({ error: "Not found" }, { status: 404 });
    }
    return NextResponse.json({ ok: true });
  }

  const next: MindMapBlock = {
    id: blockId,
    type: "mind_map",
    root: body.root as MindMapNode,
  };
  const course = await updateBlock(courseId, blockId, next, ownerId);
  if (!course) return NextResponse.json({ error: "Not found" }, { status: 404 });
  return NextResponse.json({ ok: true });
}
