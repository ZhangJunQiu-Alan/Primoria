import { NextResponse } from "next/server";
import { z } from "zod";
import { requireAuthUser } from "@/lib/auth/guard";
import { getDb, type DbOrTx } from "@/lib/db/client";
import { resolveRemediationTarget } from "@/lib/courses/course-topic";
import { courseGraphTeachable } from "@/lib/materials/folder-graph-teachable";
import { getCourse, insertPlannedLesson, lockCourse, readLessonStatus, remediationSortKey } from "@/lib/courses/store";
import { getLearningProgressJob, resolveLearningProgressDecision } from "@/lib/courses/learning-progress-jobs";
import { enqueueLessonGenerationJob, toLessonGenerationJobSummary } from "@/lib/courses/lesson-generation-jobs";
import { withRequestBudget } from "@/lib/runtime/request-budget";

export const dynamic = "force-dynamic";
// Model calls and after() work run inside this invocation (Vercel Hobby cap).
export const maxDuration = 300;

function obsoleteResponse() {
  return NextResponse.json(
    { error: "This recommendation no longer applies: its lesson or topic was removed.", code: "recommendation_obsolete" },
    { status: 409 },
  );
}

const RequestSchema = z.object({ action: z.enum(["accept", "dismiss"]) });

// Confirm or dismiss a learning-progress recommendation. On accept we materialize
// the user's choice through the unified Lesson Job system: enqueue the next outline
// lesson, or create + enqueue a same-graph remediation lesson. The user is always
// in control — nothing is generated until they confirm here.
async function handlePost(request: Request, context: { params: Promise<{ id: string; jobId: string }> }) {
  try {
    const { denied, user } = await requireAuthUser();
    if (denied) return denied;
    const ownerId = user?.id;
    if (!ownerId) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });

    const { id: courseId, jobId } = await context.params;
    const { action } = RequestSchema.parse(await request.json());

    const pending = await getLearningProgressJob(jobId, ownerId);
    // A recommendation is accepted only into the course it was made for.
    if (!pending || pending.decisionStatus !== "pending" || pending.courseId !== courseId) {
      // Not found, not owned, or no longer pending (already resolved).
      return NextResponse.json({ error: "Recommendation not found or already resolved" }, { status: 404 });
    }

    if (action === "dismiss") {
      const resolved = await resolveLearningProgressDecision(jobId, ownerId, "dismissed");
      if (!resolved) return NextResponse.json({ error: "Recommendation not found or already resolved" }, { status: 404 });
      return NextResponse.json({ status: "dismissed" }, { status: 200 });
    }

    // A recommendation whose target is gone is retired, not accepted.
    const dismissObsolete = async (tx: DbOrTx) => {
      await resolveLearningProgressDecision(jobId, ownerId, "dismissed", tx);
      return { obsolete: true } as const;
    };

    const decision = pending.decision;
    if (!decision) {
      const resolved = await resolveLearningProgressDecision(jobId, ownerId, "accepted");
      return resolved
        ? NextResponse.json({ status: "accepted" }, { status: 200 })
        : NextResponse.json({ error: "Recommendation not found or already resolved" }, { status: 404 });
    }

    if (decision.kind === "course_complete") {
      const resolved = await resolveLearningProgressDecision(jobId, ownerId, "accepted");
      return resolved
        ? NextResponse.json({ status: "accepted", kind: "course_complete" }, { status: 200 })
        : NextResponse.json({ error: "Recommendation not found or already resolved" }, { status: 404 });
    }

    if (decision.kind === "next") {
      const course = await getCourse(courseId, ownerId);
      const sorted = [...(course?.lessons ?? [])].sort((a, b) => a.sortKey - b.sortKey);
      const currentIndex = sorted.findIndex((lesson) => lesson.id === pending.lessonId);
      // New decisions pin the exact lesson. For old persisted decisions, the
      // immediate next lesson is the only safe source of truth; topic matching
      // can skip concept-frontier bundles or escape a goal-scoped course.
      const targetId = decision.targetLessonId ?? (currentIndex >= 0 ? sorted[currentIndex + 1]?.id : undefined);
      const materialized = await getDb().transaction(async (tx) => {
        // The course before the recommendation and lesson rows (see lockCourse),
        // then the target as it is now: a folder rebuild may have removed it,
        // before or after the outline above was read.
        if (!(await lockCourse(tx, courseId, ownerId))) return null;
        const currentStatus = targetId ? await readLessonStatus(tx, { courseId, lessonId: targetId, ownerId }) : null;
        if (!targetId || !currentStatus) return dismissObsolete(tx);
        // A lesson not generated yet on a folder graph with no lecture left
        // cannot be generated any more.
        if (currentStatus !== "generated" && !(await courseGraphTeachable(tx, { courseId, ownerId }))) return dismissObsolete(tx);
        const resolved = await resolveLearningProgressDecision(jobId, ownerId, "accepted", tx);
        if (!resolved) return null;
        if (currentStatus === "generated") return { job: null, status: 200 } as const;
        const result = await enqueueLessonGenerationJob({ ownerId, courseId, lessonId: targetId }, tx);
        const job = "job" in result && result.job ? toLessonGenerationJobSummary(result.job) : null;
        return { job, status: 202 } as const;
      });
      if (!materialized) return NextResponse.json({ error: "Recommendation not found or already resolved" }, { status: 404 });
      if ("obsolete" in materialized) return obsoleteResponse();
      return NextResponse.json(
        { status: "accepted", kind: "next", lessonId: targetId, job: materialized.job },
        { status: materialized.status },
      );
    }

    // remediation
    const materialized = await getDb().transaction(async (tx) => {
      // Exclusive: the remediation's place is read and taken below, and a
      // folder sync or another acceptance must not take it in between.
      if (!(await lockCourse(tx, courseId, ownerId, "update"))) return null;
      // The remediation's concept (or, for an older decision, its topic) must
      // still be one the course's graph teaches, and goes where it is taught now.
      const target = await resolveRemediationTarget(tx, {
        courseId,
        ownerId,
        topicId: decision.targetTopicId,
        conceptId: decision.targetConceptId,
      });
      if (!target) return dismissObsolete(tx);
      const resolved = await resolveLearningProgressDecision(jobId, ownerId, "accepted", tx);
      if (!resolved) return null;
      const lesson = await insertPlannedLesson({
        id: `rem_${jobId}`,
        courseId,
        ownerId,
        topicId: target.topicId,
        conceptIds: target.conceptIds,
        // The decider wrote both in the course's language.
        title: decision.proposedTitle ?? (/[\u4e00-\u9fff]/u.test(decision.reason) ? "补救练习" : "Review lesson"),
        description: decision.reason || null,
        role: "remediation",
        // Placed by the course as it is now: the decision's proposed key was
        // computed when it was made, and lessons may have been added since.
        sortKey: await remediationSortKey(tx, { courseId, ownerId, afterLessonId: resolved.lessonId }),
        triggeredFrom: resolved.lessonId,
      }, tx);
      const result = await enqueueLessonGenerationJob({ ownerId, courseId, lessonId: lesson.id }, tx);
      const job = "job" in result && result.job ? toLessonGenerationJobSummary(result.job) : null;
      return { lesson, job };
    });
    if (!materialized) return NextResponse.json({ error: "Recommendation not found or already resolved" }, { status: 404 });
    if ("obsolete" in materialized) return obsoleteResponse();
    return NextResponse.json({ status: "accepted", kind: "remediation", lessonId: materialized.lesson.id, job: materialized.job }, { status: 202 });
  } catch (error) {
    console.error("[course/learning-progress/confirm]", error);
    if (error instanceof z.ZodError) {
      return NextResponse.json({ error: "Invalid recommendation action", code: "invalid_request" }, { status: 400 });
    }
    return NextResponse.json({ error: "Failed to resolve recommendation. Please retry." }, { status: 500 });
  }
}

// Model and media calls clamp to the time left in this invocation.
export const POST = withRequestBudget(handlePost);
