import { and, eq, sql } from "drizzle-orm";

import { CourseResourceNotFoundError } from "../courses/errors";
import { enqueueLessonGenerationJob } from "../courses/lesson-generation-jobs";
import { getDb } from "../db/client";
import { lessonGenerationJobs } from "../db/schema";

// Operational recovery: puts failed jobs back into their queue. A lesson job
// goes through the learner's own retry (attempt and slice allowance reset,
// progress cleared, the lesson generating again); the other queues only carry
// an attempt count. Failed lecture analyses are retried from the folder page.

export const REQUEUE_QUEUES = ["lesson-generation", "learning-progress", "extractor"] as const;
export type RequeueQueue = (typeof REQUEUE_QUEUES)[number];

export function isRequeueQueue(value: string): value is RequeueQueue {
  return (REQUEUE_QUEUES as readonly string[]).includes(value);
}

/** Requeue the queue's failed jobs (or one of them); returns the requeued ids. */
export async function requeueFailedJobs(queue: RequeueQueue, jobId?: string): Promise<string[]> {
  const db = getDb();
  if (queue === "lesson-generation") {
    const failed = await db
      .select({ id: lessonGenerationJobs.id, ownerId: lessonGenerationJobs.ownerId, courseId: lessonGenerationJobs.courseId, lessonId: lessonGenerationJobs.lessonId })
      .from(lessonGenerationJobs)
      .where(and(eq(lessonGenerationJobs.status, "failed"), jobId ? eq(lessonGenerationJobs.id, jobId) : undefined));
    const requeued: string[] = [];
    for (const job of failed) {
      try {
        const result = await enqueueLessonGenerationJob({ ownerId: job.ownerId, courseId: job.courseId, lessonId: job.lessonId });
        if (result.kind === "retried") requeued.push(job.id);
      } catch (error) {
        // The lesson or its course was deleted meanwhile: nothing to requeue.
        if (!(error instanceof CourseResourceNotFoundError)) throw error;
      }
    }
    return requeued;
  }
  const table = queue === "learning-progress" ? "learning_progress_jobs" : "extractor_jobs";
  const rows = await db.execute<{ id: string }>(sql`
    update ${sql.raw(`public.${table}`)}
    set status = 'queued',
        ${queue === "learning-progress" ? sql.raw("stage = 'queued',") : sql.raw("")}
        attempts = 0,
        last_error = null,
        error_category = null,
        lease_owner = null,
        lease_token = null,
        lease_expires_at = null,
        heartbeat_at = null,
        started_at = null,
        completed_at = null,
        updated_at = now()
    where status = 'failed'${jobId ? sql` and id = ${jobId}` : sql.raw("")}
    returning id
  `);
  return [...rows].map((row) => String(row.id));
}
