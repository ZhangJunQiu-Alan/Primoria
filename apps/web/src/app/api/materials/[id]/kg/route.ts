import { NextResponse } from "next/server";

import { requireConfiguredAuthUser } from "@/lib/auth/guard";
import { retryLectureKg } from "@/lib/materials/folders";
import { withRequestBudget } from "@/lib/runtime/request-budget";

export const runtime = "nodejs";
// Model calls and after() work run inside this invocation (Vercel Hobby cap).
export const maxDuration = 300;

// Re-queue a lecture whose small KG build failed.
async function handlePost(_request: Request, context: { params: Promise<{ id: string }> }) {
  const { denied, user } = await requireConfiguredAuthUser("materials");
  if (denied || !user) return denied ?? NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  const { id } = await context.params;
  try {
    const material = await retryLectureKg(user.id, id);
    if (!material) return NextResponse.json({ error: "Only a failed lecture in a subject folder can be retried.", code: "not_retryable" }, { status: 409 });
    return NextResponse.json({ material });
  } catch (error) {
    console.error("[materials] KG retry failed", error);
    return NextResponse.json({ error: "Retry failed. Please retry." }, { status: 503 });
  }
}

// Model and media calls clamp to the time left in this invocation.
export const POST = withRequestBudget(handlePost);
