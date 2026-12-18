import { NextResponse } from "next/server";
import { requireAuthUser } from "@/lib/auth/guard";
import { listActiveLessonGenerationJobsByOwner } from "@/lib/courses/lesson-generation-jobs";
import { withRequestBudget } from "@/lib/runtime/request-budget";

export const dynamic = "force-dynamic";
// Model calls and after() work run inside this invocation (Vercel Hobby cap).
export const maxDuration = 300;

// Owner-scoped active lesson jobs (queued/running/failed) for the Library poller
// (engineering doc §13.5). Separate from the legacy course-generation-jobs feed.
async function handleGet() {
  const { denied, user } = await requireAuthUser();
  if (denied) return denied;
  return NextResponse.json({ jobs: await listActiveLessonGenerationJobsByOwner(user?.id ?? null) });
}

// Model and media calls clamp to the time left in this invocation.
export const GET = withRequestBudget(handleGet);
