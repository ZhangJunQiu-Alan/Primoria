import { NextResponse } from "next/server";
import { z } from "zod";
import { saveCodeBlockSource, saveMindMapRoot } from "@/lib/courses/store";
import { requireAuthUser } from "@/lib/auth/guard";
import { CourseEditConflictError } from "@/lib/courses/errors";
import type { MindMapNode } from "@/lib/courses/types";
import { storableJson } from "@/lib/db/storable";

import { MAX_CODE_BLOCK_CHARS, mindMapBytes, MAX_MIND_MAP_BYTES } from "@/lib/courses/block-limits";

const PatchSchema = z.discriminatedUnion("type", [
  // `base`: the root the editor last knew saved (null for none); required, so
  // a save is never applied over a map it did not start from.
  z.object({ type: z.literal("mind_map"), root: z.record(z.string(), z.unknown()), base: z.unknown().refine((value) => value !== undefined, "base is required") }),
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

  const parsed = PatchSchema.safeParse(await request.json().catch(() => null));
  if (!parsed.success) return NextResponse.json({ error: "Invalid block update.", code: "invalid" }, { status: 400 });
  const body = parsed.data;
  const ownerId = user?.id ?? null;
  if (body.type === "code" ? body.code.length > MAX_CODE_BLOCK_CHARS : mindMapBytes(body.root) > MAX_MIND_MAP_BYTES) {
    return NextResponse.json(
      {
        error: body.type === "code"
          ? `This code is too long to save (at most ${MAX_CODE_BLOCK_CHARS.toLocaleString("en")} characters).`
          : "This mind map is too large to save.",
        code: "too_large",
      },
      { status: 413 },
    );
  }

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

  const result = await saveMindMapRoot(courseId, blockId, { root: storableJson(body.root) as MindMapNode, base: body.base }, ownerId);
  if (result.ok) return NextResponse.json({ ok: true, block: result.block });
  if (result.reason === "not_found") return NextResponse.json({ error: "Not found" }, { status: 404 });
  return NextResponse.json(
    result.reason === "stale"
      ? { error: "This mind map changed since it was opened. Reload to see the latest version.", code: "stale" }
      : { error: "This block is no longer a mind map. Reload to see the latest version.", code: "block_changed" },
    { status: 409 },
  );
}
