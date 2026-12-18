import { NextResponse } from "next/server";
import { enqueueLessonGenerationJob, toLessonGenerationJobSummary } from "@/lib/courses/lesson-generation-jobs";
import { requireAuthUser } from "@/lib/auth/guard";
import { CourseResourceNotFoundError } from "@/lib/courses/errors";
import { withRequestBudget } from "@/lib/runtime/request-budget";

export const dynamic = "force-dynamic";
// Model calls and after() work run inside this invocation (Vercel Hobby cap).
export const maxDuration = 300;

// Lazy lesson enqueue / manual retry (engineering doc §12.2). Idempotent: returns
// the existing queued/running job, manually retries a failed job, or reports an
// already-generated lesson. The model never runs in this route; no settings.
async function handlePost(_request: Request, context: { params: Promise<{ id: string; lessonId: string }> }) {
  try {
    const { denied, user } = await requireAuthUser();
    if (denied) return denied;
    const ownerId = user?.id;
    if (!ownerId) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });

    const { id, lessonId } = await context.params;
    const result = await enqueueLessonGenerationJob({ ownerId, courseId: id, lessonId });

    if (result.kind === "already_generated") {
      return NextResponse.json(
        { status: "completed", job: result.job ? toLessonGenerationJobSummary(result.job) : null },
        { status: 200 },
      );
    }
    return NextResponse.json({ status: result.kind, job: toLessonGenerationJobSummary(result.job) }, { status: 202 });
  } catch (error) {
    console.error("[course/lesson/generate]", error);
    if (error instanceof CourseResourceNotFoundError) {
      return NextResponse.json({ error: error.message, code: error.code }, { status: 404 });
    }
    return NextResponse.json({ error: "Lesson generation failed. Please retry." }, { status: 500 });
  }
}

// Model and media calls clamp to the time left in this invocation.
export const POST = withRequestBudget(handlePost);
