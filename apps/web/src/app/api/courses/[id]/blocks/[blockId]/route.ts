import { NextResponse } from "next/server";
import { z } from "zod";
import { saveCodeBlockSource, saveMindMapRoot } from "@/lib/courses/store";
import { requireAuthUser } from "@/lib/auth/guard";
import { CourseEditConflictError } from "@/lib/courses/errors";
import type { MindMapNode } from "@/lib/courses/types";
import { storableJson, storableString } from "@/lib/db/storable";
import { jsonResponse } from "@/lib/http/json-response";

import { MAX_CODE_BLOCK_CHARS, mindMapBytes, MAX_MIND_MAP_BYTES } from "@/lib/courses/block-limits";

const PatchSchema = z.discriminatedUnion("type", [
  // `base`: the root the editor last knew saved (null for none); required, so
  // a save is never applied over a map it did not start from.
  z.object({ type: z.literal("mind_map"), root: z.record(z.string(), z.unknown()), base: z.unknown().refine((value) => value !== undefined, "base is required") }),
  // `base`: the source and language the editor last knew saved;
  // `lessonCreatedAt`: when the lesson it was opened in was created.
  z.object({ type: z.literal("code"), code: z.string(), base: z.object({ code: z.string(), language: z.string() }), lessonCreatedAt: z.number().int().optional() }),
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
  const result = body.type === "code"
    // As Postgres can store it (a refusal of the write would be a server
    // error the editor retries before every later save).
    ? await saveCodeBlockSource(courseId, blockId, { code: storableString(body.code), base: { ...body.base, code: storableString(body.base.code) }, lessonCreatedAt: body.lessonCreatedAt ?? null }, ownerId)
    : await saveMindMapRoot(courseId, blockId, { root: storableJson(body.root) as MindMapNode, base: body.base }, ownerId);
  // The block and its lesson as stored: the reader keeps whichever copy of a
  // lesson is newer, so a late answer cannot undo a later change. A lesson
  // can outgrow Vercel's buffered-response cap: jsonResponse streams it.
  if (result.ok) return jsonResponse({ ok: true, block: result.block, lesson: result.lesson });
  if (result.reason === "not_found") return NextResponse.json({ error: "Not found" }, { status: 404 });
  const what = body.type === "code" ? "This code" : "This mind map";
  const refusal = {
    stale: `${what} changed since it was opened. Reload to see the latest version.`,
    block_changed: `This block is no longer ${body.type === "code" ? "code" : "a mind map"}. Reload to see the latest version.`,
    lesson_generating: "This lesson is being written again. Reload once it is ready.",
  }[result.reason];
  // With the lesson as it is now, for the reader (streamed like a save's).
  return jsonResponse({ error: refusal, code: result.reason, lesson: result.lesson }, { status: 409 });
}
