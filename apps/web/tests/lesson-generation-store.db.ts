#!/usr/bin/env tsx
import {
  TEST_DB_AVAILABLE,
  finish,
  ok,
  resetTestDb,
  seedCourse,
  seedLesson,
  seedUser,
  setupTestDb,
  skipWithoutTestDb,
  teardownTestDb,
  waitPastLease,
} from "./helpers/test-db";
import { CURRENT_CHECKPOINT_VERSIONS } from "../src/lib/ai/course-generation/versions";
import { CourseResourceNotFoundError } from "../src/lib/courses/errors";

const NAME = "lesson-generation-store.db";

async function main() {
  if (skipWithoutTestDb(NAME)) return;
  const sql = await setupTestDb();
  const store = await import("../src/lib/courses/lesson-generation-jobs");

  let seq = 0;
  // Fresh isolated owner/course; returns a brand-new planned lesson id per call.
  async function freshLesson(): Promise<{ ownerId: string; courseId: string; lessonId: string }> {
    seq += 1;
    const ownerId = `u_${seq}`;
    const courseId = `crs_${seq}`;
    const lessonId = `lsn_${seq}`;
    await seedUser(sql, ownerId);
    await seedCourse(sql, { id: courseId, ownerId });
    await seedLesson(sql, { id: lessonId, courseId, ownerId });
    return { ownerId, courseId, lessonId };
  }

  try {
    await resetTestDb(sql);

    {
      const { ownerId, courseId, lessonId } = await freshLesson();
      await store.enqueueLessonGenerationJob({ ownerId, courseId, lessonId });
      const first = await store.claimNextLessonGenerationJob({ workerId: "sweep-first", expireExhausted: false });
      ok(first?.job.lessonId === lessonId, "worker claims a queued lesson without sweeping");
      await sql`update lesson_generation_jobs set lease_expires_at = now() - interval '1 second', slice_count = 11 where id=${first!.job.id}`;
      const second = await store.claimNextLessonGenerationJob({ workerId: "sweep-second", expireExhausted: false });
      ok(second?.job.id === first!.job.id, "worker reclaims an expired lease with attempts remaining without sweeping");
      ok(second?.job.sliceCount === 0, "a reclaimed expired attempt starts with a fresh slice allowance");
      await sql`update lesson_generation_jobs set attempts = max_attempts, lease_expires_at = now() - interval '1 second' where id=${second!.job.id}`;
      await sql`update lessons set blocks = ${sql.json([{ id: "preview", type: "text", content: "preview" }])} where id=${lessonId}`;
      const remaining = await store.claimNextLessonGenerationJob({ workerId: "sweep-third", expireExhausted: false });
      ok(!remaining, "worker skips an expired lease with no attempts remaining");
      const [before] = await sql`select status from lesson_generation_jobs where id=${first!.job.id}`;
      ok(before.status === "running", "exhausted lease stays running until the separate sweep");
      await store.failExhaustedLessonGenerationJobs();
      const [job] = await sql`select status, error_category from lesson_generation_jobs where id=${first!.job.id}`;
      const [lesson] = await sql`select status, blocks from lessons where id=${lessonId}`;
      ok(job.status === "failed" && job.error_category === "lease_lost", "sweep fails the exhausted lease");
      ok(lesson.status === "planned" && lesson.blocks === null, "sweep restores the lesson to planned, without its preview");
    }

    // ── §17.1 enqueue + ownership ────────────────────────────────────────────
    {
      const { ownerId, courseId, lessonId } = await freshLesson();
      const e1 = await store.enqueueLessonGenerationJob({ ownerId, courseId, lessonId });
      ok(e1.kind === "queued", "enqueue creates one queued job");
      const lr = await sql`select status from lessons where id=${lessonId}`;
      ok(lr[0].status === "generating", "enqueue sets lesson generating");
      const e2 = await store.enqueueLessonGenerationJob({ ownerId, courseId, lessonId });
      ok(e2.kind === "queued" && e2.job?.id === e1.job?.id, "repeated enqueue returns the same job");
      const denied = await store.getLessonGenerationJob(e1.job!.id, "intruder");
      ok(denied === undefined, "ownership check rejects another user");
    }

    // ── §17.1 claim / lease / fencing ────────────────────────────────────────
    {
      const { ownerId, courseId, lessonId } = await freshLesson();
      await store.enqueueLessonGenerationJob({ ownerId, courseId, lessonId });

      // One worker wins a concurrent claim.
      const [c1, c2] = await Promise.all([
        store.claimNextLessonGenerationJob({ workerId: "wa" }),
        store.claimNextLessonGenerationJob({ workerId: "wb" }),
      ]);
      const winners = [c1, c2].filter((c) => c?.job.lessonId === lessonId);
      ok(winners.length === 1, "exactly one worker wins the concurrent claim");
      const claim1 = winners[0]!;
      const worker1 = claim1.workerId;
      ok(claim1.job.attempts === 1, "claim increments attempts to 1");

      // Active lease cannot be reclaimed.
      const reclaimActive = await store.claimNextLessonGenerationJob({ workerId: "wc" });
      ok(!reclaimActive || reclaimActive.job.id !== claim1.job.id, "active lease cannot be reclaimed");

      // Heartbeat extends the lease.
      await sql`update lesson_generation_jobs set lease_expires_at = now() + interval '60 seconds' where id=${claim1.job.id}`;
      const before = (await sql`select lease_expires_at from lesson_generation_jobs where id=${claim1.job.id}`)[0].lease_expires_at;
      ok(await store.renewLessonGenerationLease(claim1.job.id, worker1, claim1.leaseToken), "heartbeat renews active lease");
      const after = (await sql`select lease_expires_at from lesson_generation_jobs where id=${claim1.job.id}`)[0].lease_expires_at;
      ok(new Date(after).getTime() > new Date(before).getTime(), "heartbeat extends lease expiry");

      // Expire the lease, then a second worker reclaims with a NEW token.
      await sql`update lesson_generation_jobs set lease_expires_at = now() - interval '1 second' where id=${claim1.job.id}`;
      const claim2 = await store.claimNextLessonGenerationJob({ workerId: "wd" });
      ok(claim2?.job.id === claim1.job.id, "expired lease can be reclaimed");
      ok(claim2!.leaseToken !== claim1.leaseToken, "reclaim generates a new lease token");
      ok(claim2!.job.attempts === 2, "reclaim increments attempts");

      // Stale (old) token can do nothing.
      const stale = { jobId: claim1.job.id, workerId: worker1, leaseToken: claim1.leaseToken };
      ok(!(await store.renewLessonGenerationLease(stale.jobId, stale.workerId, stale.leaseToken)), "old token cannot heartbeat");
      ok(!(await store.updateLessonGenerationStage(stale, { stage: "writing" })), "old token cannot update stage");
      ok(!(await store.incrementLessonGenerationProgress(stale)), "old token cannot update progress");
      ok(
        !(await store.upsertLessonGenerationCheckpoint(stale, { checkpointKey: "x", kind: "batch", payload: [], versions: CURRENT_CHECKPOINT_VERSIONS })),
        "old token cannot write checkpoint",
      );
      ok((await store.failLessonGenerationJob(stale, { error: "e", category: "provider", retryable: true })).ok === false, "old token cannot fail job");
      ok((await store.publishLessonAndCompleteJob(stale, { title: "T", blocks: [], estimatedMinutes: 1 })).ok === false, "old token cannot publish");

      // Parser-invalid Mermaid is rejected before persistence, even with an
      // otherwise valid active fence.
      const fresh2 = { jobId: claim2!.job.id, workerId: "wd", leaseToken: claim2!.leaseToken };
      let invalidMermaidRejected = false;
      try {
        await store.publishLessonAndCompleteJob(fresh2, {
          title: "Broken",
          blocks: [{
            id: "blk_bad",
            type: "visual" as const,
            title: "Broken",
            description: "Broken diagram",
            engine: "mermaid" as const,
            mermaidDefinition: "flowchart LR\nA[Broken --> B",
          }],
          estimatedMinutes: 9,
        });
      } catch (error) {
        invalidMermaidRejected = error instanceof Error && error.name === "InvalidMermaidDefinitionError";
      }
      ok(invalidMermaidRejected, "invalid Mermaid cannot publish");
      const beforeValidPublish = await sql`select status, blocks from lessons where id=${lessonId}`;
      ok(beforeValidPublish[0].status === "generating" && beforeValidPublish[0].blocks === null, "invalid Mermaid writes nothing");

      // Active (new) token can publish; completed job is not reclaimable.
      ok((await store.publishLessonAndCompleteJob(fresh2, { title: "Final", blocks: [], estimatedMinutes: 9 })).ok === true, "active token publishes atomically");
      const reclaimCompleted = await store.claimNextLessonGenerationJob({ workerId: "we" });
      ok(!reclaimCompleted || reclaimCompleted.job.id !== claim2!.job.id, "completed job cannot be reclaimed");
    }

    // ── §17.1 manual retry resets attempts ───────────────────────────────────
    {
      const { ownerId, courseId, lessonId } = await freshLesson();
      await store.enqueueLessonGenerationJob({ ownerId, courseId, lessonId });
      const claim = await store.claimNextLessonGenerationJob({ workerId: "wf" });
      const fence = { jobId: claim!.job.id, workerId: "wf", leaseToken: claim!.leaseToken };
      // Exhaust attempts → permanent failure.
      await sql`update lesson_generation_jobs set attempts = max_attempts where id=${fence.jobId}`;
      await sql`update lessons set blocks = ${sql.json([{ id: "preview", type: "text", content: "preview" }])} where id=${lessonId}`;
      const failed = await store.failLessonGenerationJob(fence, { error: "boom", category: "writer", retryable: true });
      ok(failed.ok && failed.status === "failed", "exhausted attempts → failed");
      const lr = await sql`select status, blocks from lessons where id=${lessonId}`;
      ok(lr[0].status === "planned" && lr[0].blocks === null, "permanent failure resets lesson to planned, without its preview");
      const retry = await store.enqueueLessonGenerationJob({ ownerId, courseId, lessonId });
      ok(retry.kind === "retried", "manual retry reuses the row");
      const jr = await sql`select status, stage, attempts from lesson_generation_jobs where id=${claim!.job.id}`;
      ok(jr[0].attempts === 0 && jr[0].status === "queued" && jr[0].stage === "queued", "manual retry resets attempts/status/stage");
    }

    // ── §17.2 checkpoint idempotency + version roundtrip ──────────────────────
    {
      const { ownerId, courseId, lessonId } = await freshLesson();
      await store.enqueueLessonGenerationJob({ ownerId, courseId, lessonId });
      const claim = await store.claimNextLessonGenerationJob({ workerId: "wg" });
      const fence = { jobId: claim!.job.id, workerId: "wg", leaseToken: claim!.leaseToken };

      await store.upsertLessonGenerationCheckpoint(fence, { checkpointKey: "plan:v1", kind: "plan", payload: { a: 1 }, versions: CURRENT_CHECKPOINT_VERSIONS });
      await store.upsertLessonGenerationCheckpoint(fence, { checkpointKey: "plan:v1", kind: "plan", payload: { a: 2 }, versions: { ...CURRENT_CHECKPOINT_VERSIONS, grounding: "g_plan" } });
      await store.upsertLessonGenerationCheckpoint(fence, { checkpointKey: "batch:quiz:14", kind: "batch", payload: [{ order: 14 }], versions: { ...CURRENT_CHECKPOINT_VERSIONS, grounding: "g_old" } });
      await store.upsertLessonGenerationCheckpoint(fence, { checkpointKey: "batch:quiz:14", kind: "batch", payload: [{ order: 14 }], versions: { ...CURRENT_CHECKPOINT_VERSIONS, grounding: "g_batch" } });
      await store.upsertLessonGenerationCheckpoint(fence, { checkpointKey: "batch:legacy", kind: "batch", payload: [], versions: CURRENT_CHECKPOINT_VERSIONS });
      const cps = await store.loadLessonGenerationCheckpoints(fence.jobId);
      ok(cps.length === 3, "idempotent upserts keep one row per key");
      ok(cps.find((c) => c.checkpointKey === "plan:v1")?.versions.grounding === "g_plan", "a plan checkpoint keeps its grounding (set on update)");
      ok(cps.find((c) => c.checkpointKey === "batch:quiz:14")?.versions.grounding === "g_batch", "a batch checkpoint keeps its grounding (replaced on update)");
      ok(cps.find((c) => c.checkpointKey === "batch:legacy")?.versions.grounding === undefined, "a checkpoint written without grounding reads without it");
      const plan = cps.find((c) => c.checkpointKey === "plan:v1");
      ok(plan?.kind === "plan" && (plan?.payload as { a: number }).a === 2, "checkpoint upsert overwrites payload");
      ok(
        plan?.versions.irVersion === CURRENT_CHECKPOINT_VERSIONS.irVersion && plan?.versions.promptVersion === CURRENT_CHECKPOINT_VERSIONS.promptVersion,
        "checkpoint versions round-trip",
      );

      // Fenced deletion helpers.
      ok(await store.deleteLessonGenerationBatchCheckpoints(fence), "batch checkpoints deletable (fenced)");
      const afterBatch = await store.loadLessonGenerationCheckpoints(fence.jobId);
      ok(afterBatch.length === 1 && afterBatch[0].kind === "plan", "batch delete keeps the plan checkpoint");
      ok(await store.deleteLessonGenerationPlanAndDependents(fence), "plan+dependents deletable (fenced)");
      ok((await store.loadLessonGenerationCheckpoints(fence.jobId)).length === 0, "plan+dependents delete clears all checkpoints");
    }

    // ── serverless slices: yield keeps progress and does not consume attempts ──
    {
      // Claims take the oldest queued job; start from an empty queue.
      await resetTestDb(sql);
      const { ownerId, courseId, lessonId } = await freshLesson();
      await store.enqueueLessonGenerationJob({ ownerId, courseId, lessonId });
      const claim = await store.claimNextLessonGenerationJob({ workerId: "slice-1", expireExhausted: false });
      ok(claim?.job.lessonId === lessonId && claim.job.attempts === 1 && claim.job.sliceCount === 0, "first slice claims attempt 1, slice 0");
      const fence = { jobId: claim!.job.id, workerId: "slice-1", leaseToken: claim!.leaseToken };
      await store.updateLessonGenerationStage(fence, { stage: "writing", progressCompleted: 2, progressTotal: 5 });
      await store.upsertLessonGenerationCheckpoint(fence, { checkpointKey: "plan", kind: "plan", payload: { p: 1 }, versions: CURRENT_CHECKPOINT_VERSIONS });

      const yielded = await store.yieldLessonGenerationJob(fence);
      ok(yielded.ok && yielded.status === "queued", "yield requeues the job");
      const [afterYield] = await sql`select status, stage, attempts, slice_count, progress_completed, lease_token from lesson_generation_jobs where id=${fence.jobId}`;
      ok(afterYield.status === "queued" && afterYield.stage === "writing", "yield keeps the stage for progress display");
      ok(afterYield.attempts === 0 && afterYield.slice_count === 1, "yield gives back the attempt and counts the slice");
      ok(afterYield.progress_completed === 2 && afterYield.lease_token === null, "yield keeps progress and clears the lease");
      ok((await store.loadLessonGenerationCheckpoints(fence.jobId)).length === 1, "yield keeps checkpoints");
      const [lessonAfterYield] = await sql`select status from lessons where id=${lessonId}`;
      ok(lessonAfterYield.status === "generating", "lesson stays generating across slices");

      ok(!(await store.yieldLessonGenerationJob(fence)).ok, "a stale fence cannot yield again");

      const next = await store.claimNextLessonGenerationJob({ workerId: "slice-2", expireExhausted: false });
      ok(next?.job.id === fence.jobId && next.job.attempts === 1 && next.job.sliceCount === 1, "next slice resumes without an extra attempt");

      // Slice cap: the last allowed yield fails the job and frees the lesson.
      await sql`update lesson_generation_jobs set slice_count = ${store.MAX_LESSON_SLICES - 1} where id=${fence.jobId}`;
      await sql`update lessons set blocks = ${sql.json([{ id: "preview", type: "text", content: "preview" }])} where id=${lessonId}`;
      const capped = await store.yieldLessonGenerationJob({ jobId: fence.jobId, workerId: "slice-2", leaseToken: next!.leaseToken });
      ok(capped.ok && capped.status === "failed", "yield past the slice cap fails the job");
      const [cappedJob] = await sql`select status, error_category from lesson_generation_jobs where id=${fence.jobId}`;
      const [cappedLesson] = await sql`select status, blocks from lessons where id=${lessonId}`;
      ok(cappedJob.status === "failed" && cappedJob.error_category === "budget", "capped job records the budget category");
      ok(cappedLesson.status === "planned" && cappedLesson.blocks === null, "capped job returns the lesson to planned, without its preview");

      const retried = await store.enqueueLessonGenerationJob({ ownerId, courseId, lessonId });
      ok(retried.kind === "retried" && retried.job?.sliceCount === 0, "retry after failure resets the slice count");

      // The operational requeue takes the same path: a slice-exhausted job
      // starts over with a fresh slice allowance and its lesson generating.
      await sql`update lesson_generation_jobs
                set status = 'failed', stage = 'failed', slice_count = ${store.MAX_LESSON_SLICES}, progress_completed = 2, progress_total = 5
                where id = ${fence.jobId}`;
      await sql`update lessons set status = 'planned' where id = ${lessonId}`;
      const { requeueFailedJobs } = await import("../src/lib/jobs/requeue-failed");
      const requeued = await requeueFailedJobs("lesson-generation", fence.jobId);
      const [requeuedJob] = await sql`select status, attempts, slice_count, progress_completed from lesson_generation_jobs where id=${fence.jobId}`;
      const [requeuedLesson] = await sql`select status from lessons where id=${lessonId}`;
      ok(requeued.length === 1 && requeued[0] === fence.jobId, "the operational requeue picks the failed job");
      ok(
        requeuedJob.status === "queued" && requeuedJob.attempts === 0 && requeuedJob.slice_count === 0 && requeuedJob.progress_completed === 0,
        `the requeued job starts with fresh attempts and slices (${JSON.stringify(requeuedJob)})`,
      );
      ok(requeuedLesson.status === "generating", "the requeued job's lesson is generating again");
      await sql`update lesson_generation_jobs set status = 'completed', lease_owner = null, lease_token = null, lease_expires_at = null
                where status in ('queued', 'running') and id <> ${fence.jobId}`;
      const resumed = await store.claimNextLessonGenerationJob({ workerId: "slice-3", expireExhausted: false });
      ok(resumed?.job.id === fence.jobId, "the requeued job is claimed again");
      const yieldedAgain = await store.yieldLessonGenerationJob({ jobId: fence.jobId, workerId: "slice-3", leaseToken: resumed!.leaseToken });
      ok(yieldedAgain.ok && yieldedAgain.status === "queued", "the requeued job can yield a slice again");
    }

    await resetTestDb(sql);
    // ── publications and course edits of one course ─────────────────────────
    {
      const courses = await import("../src/lib/courses/store");
      const { getDb } = await import("../src/lib/db/client");
      const { sql: sqlTag } = await import("drizzle-orm");
      async function twoLessonCourse() {
        // Earlier scenarios' jobs out of the way: claims below find these.
        await sql`update lesson_generation_jobs set status = 'completed', lease_owner = null, lease_token = null, lease_expires_at = null where status in ('queued', 'running')`;
        const { ownerId, courseId, lessonId } = await freshLesson();
        const second = `${lessonId}_b`;
        await seedLesson(sql, { id: second, courseId, ownerId });
        return { ownerId, courseId, first: lessonId, second };
      }
      async function claimFor(lessonId: string, workerId: string) {
        const others: string[] = [];
        try {
          for (let attempt = 0; attempt < 20; attempt += 1) {
            const claim = await store.claimNextLessonGenerationJob({ workerId, expireExhausted: false });
            if (!claim) break;
            if (claim.job.lessonId === lessonId) return { jobId: claim.job.id, workerId, leaseToken: claim.leaseToken };
            others.push(claim.job.id);
          }
        } finally {
          for (const id of others) {
            await sql`update lesson_generation_jobs set status = 'queued', attempts = attempts - 1, lease_owner = null, lease_token = null, lease_expires_at = null where id = ${id}`;
          }
        }
        throw new Error(`could not claim ${lessonId}`);
      }

      // Two lessons of one course published at once: the course counts both.
      let wrongTotals = 0;
      for (let round = 0; round < 6; round += 1) {
        const { ownerId, courseId, first, second } = await twoLessonCourse();
        await store.enqueueLessonGenerationJob({ ownerId, courseId, lessonId: first });
        await store.enqueueLessonGenerationJob({ ownerId, courseId, lessonId: second });
        const fenceA = await claimFor(first, `pa_${round}`);
        const fenceB = await claimFor(second, `pb_${round}`);
        const [a, b] = await Promise.all([
          store.publishLessonAndCompleteJob(fenceA, { title: "A", blocks: [], estimatedMinutes: 12 }),
          store.publishLessonAndCompleteJob(fenceB, { title: "B", blocks: [], estimatedMinutes: 15 }),
        ]);
        const [course] = await sql`select estimated_minutes from courses where id = ${courseId}`;
        if (!a.ok || !b.ok || Number(course.estimated_minutes) !== 27) wrongTotals += 1;
      }
      ok(wrongTotals === 0, `concurrent publications of one course count every lesson (${wrongTotals} wrong)`);

      // A block edit that starts while a lesson of the course is being
      // published edits the course as it is after the publication, and never
      // puts the published lesson back to planned.
      {
        const { ownerId, courseId, first, second } = await twoLessonCourse();
        await sql`update lessons set status = 'generated', blocks = ${sql.json([{ id: "blk_keep", type: "text", content: "keep" }, { id: "blk_drop", type: "text", content: "drop" }])} where id = ${first}`;
        let release = () => {};
        let locked = () => {};
        const held = new Promise<void>((resolve) => { release = resolve; });
        const lockTaken = new Promise<void>((resolve) => { locked = resolve; });
        // What a publication does under the course lock.
        const publishing = getDb().transaction(async (tx) => {
          await tx.execute(sqlTag`select id from courses where id = ${courseId} for update`);
          await tx.execute(sqlTag`update lessons set status = 'generated', blocks = '[]'::jsonb where id = ${second}`);
          locked();
          await held;
        });
        await lockTaken;
        let settled = false;
        const editing = courses.removeBlock(courseId, "blk_drop", ownerId).then((course) => { settled = true; return course; });
        await new Promise((resolve) => setTimeout(resolve, 300));
        ok(!settled, "a course edit waits for the publication holding the course");
        release();
        await publishing;
        const edited = await editing;
        ok(edited?.lessons.find((lesson) => lesson.id === first)?.blocks?.length === 1, "the edit applied");
        const [published] = await sql`select status, blocks from lessons where id = ${second}`;
        ok(published.status === "generated" && Array.isArray(published.blocks), "the lesson published meanwhile stays generated");

        // Archiving touches only the course row.
        await sql`update lessons set status = 'planned', blocks = null where id = ${second}`;
        const archived = await courses.archiveCourse(courseId, ownerId);
        ok(Boolean(archived?.archivedAt), "the course is archived");
        await sql`update lessons set status = 'generated', blocks = '[]'::jsonb where id = ${second}`;
        await courses.unarchiveCourse(courseId, ownerId);
        const [afterArchive] = await sql`select status from lessons where id = ${second}`;
        ok(afterArchive.status === "generated", "archive/unarchive never rewrite lessons");
      }

      // A publication whose lease runs out while it waits for the course
      // publishes nothing (the lease is checked against the clock, after the
      // wait), even when nobody reclaimed the job yet.
      {
        const { ownerId, courseId, first } = await twoLessonCourse();
        await store.enqueueLessonGenerationJob({ ownerId, courseId, lessonId: first });
        const fence = await claimFor(first, "lapse_worker");
        await sql`update lesson_generation_jobs set lease_expires_at = now() + interval '1 second' where id = ${fence.jobId}`;
        let release = () => {};
        let locked = () => {};
        const held = new Promise<void>((resolve) => { release = resolve; });
        const lockTaken = new Promise<void>((resolve) => { locked = resolve; });
        const holder = getDb().transaction(async (tx) => {
          await tx.execute(sqlTag`select id from courses where id = ${courseId} for update`);
          locked();
          await held;
        });
        await lockTaken;
        const publishing = store.publishLessonAndCompleteJob(fence, { title: "Late", blocks: [], estimatedMinutes: 30 });
        await new Promise((resolve) => setTimeout(resolve, 1_500));
        await waitPastLease(sql, "lesson_generation_jobs", fence.jobId);
        release();
        await holder;
        ok((await publishing).ok === false, "a lease that lapsed during the wait cannot publish");
        const [lesson] = await sql`select status from lessons where id = ${first}`;
        const [course] = await sql`select estimated_minutes from courses where id = ${courseId}`;
        ok(lesson.status !== "generated" && Number(course.estimated_minutes) === 0, "nothing was written");
      }

      // The same when the wait is for the job row itself, held by a
      // transaction that only locks it (as a checkpoint write does): the lease
      // is checked once the row lock is held, for the final publication and
      // for a preview publication alike.
      for (const kind of ["final", "preview"] as const) {
        const { ownerId, courseId, first } = await twoLessonCourse();
        await store.enqueueLessonGenerationJob({ ownerId, courseId, lessonId: first });
        const fence = await claimFor(first, `lapse_job_${kind}`);
        await sql`update lesson_generation_jobs set lease_expires_at = now() + interval '1 second' where id = ${fence.jobId}`;
        let release = () => {};
        let locked = () => {};
        const held = new Promise<void>((resolve) => { release = resolve; });
        const lockTaken = new Promise<void>((resolve) => { locked = resolve; });
        const holder = getDb().transaction(async (tx) => {
          await tx.execute(sqlTag`select id from lesson_generation_jobs where id = ${fence.jobId} for update`);
          locked();
          await held;
        });
        await lockTaken;
        const preview = [{ id: "blk_late", type: "text" as const, title: "Late", markdown: "Late." }];
        const publishing = kind === "final"
          ? store.publishLessonAndCompleteJob(fence, { title: "Late", blocks: preview, estimatedMinutes: 30 })
          : store.publishPartialLessonBlocks(fence, { blocks: preview });
        await new Promise((resolve) => setTimeout(resolve, 1_500));
        await waitPastLease(sql, "lesson_generation_jobs", fence.jobId);
        release();
        await holder;
        ok((await publishing).ok === false, `a lease that lapsed while the job row was held cannot publish (${kind})`);
        const [lesson] = await sql`select status, blocks from lessons where id = ${first}`;
        ok(lesson.status !== "generated" && lesson.blocks === null, `nothing was written (${kind})`);
      }

      // The same for every other write a worker fences on its job row: a
      // checkpoint written or deleted, and a lease renewal, that waited for
      // the row past the lease change nothing.
      for (const op of ["upsert", "deleteKeys", "deleteBatches", "deletePlan", "renew", "stage", "increment"] as const) {
        const { ownerId, courseId, first } = await twoLessonCourse();
        await store.enqueueLessonGenerationJob({ ownerId, courseId, lessonId: first });
        const fence = await claimFor(first, `lapse_ckpt_${op}`);
        for (const [key, kind] of [["plan", "plan"], ["batch_1", "batch"]] as const) {
          ok(await store.upsertLessonGenerationCheckpoint(fence, { checkpointKey: key, kind, payload: [], versions: CURRENT_CHECKPOINT_VERSIONS }), `checkpoint ${key} is written (${op})`);
        }
        await sql`update lesson_generation_jobs set lease_expires_at = now() + interval '1 second' where id = ${fence.jobId}`;
        const [{ lease_expires_at: leaseBefore, stage: stageBefore, progress_completed: progressBefore }] =
          await sql`select lease_expires_at, stage, progress_completed from lesson_generation_jobs where id = ${fence.jobId}`;
        let release = () => {};
        let locked = () => {};
        const held = new Promise<void>((resolve) => { release = resolve; });
        const lockTaken = new Promise<void>((resolve) => { locked = resolve; });
        const holder = getDb().transaction(async (tx) => {
          await tx.execute(sqlTag`select id from lesson_generation_jobs where id = ${fence.jobId} for update`);
          locked();
          await held;
        });
        await lockTaken;
        const writing = op === "upsert"
          ? store.upsertLessonGenerationCheckpoint(fence, { checkpointKey: "batch_2", kind: "batch", payload: [], versions: CURRENT_CHECKPOINT_VERSIONS })
          : op === "deleteKeys"
            ? store.deleteLessonGenerationCheckpoints(fence, ["batch_1"])
            : op === "deleteBatches"
              ? store.deleteLessonGenerationBatchCheckpoints(fence)
              : op === "deletePlan"
                ? store.deleteLessonGenerationPlanAndDependents(fence)
                : op === "stage"
                  ? store.updateLessonGenerationStage(fence, { stage: "writing", progressCompleted: 7, progressTotal: 9 })
                  : op === "increment"
                    ? store.incrementLessonGenerationProgress(fence)
                    : store.renewLessonGenerationLease(fence.jobId, fence.workerId, fence.leaseToken);
        await new Promise((resolve) => setTimeout(resolve, 1_500));
        await waitPastLease(sql, "lesson_generation_jobs", fence.jobId);
        release();
        await holder;
        ok((await writing) === false, `a lease that lapsed while the job row was held cannot ${op}`);
        const keys = (await sql`select checkpoint_key from lesson_generation_checkpoints where job_id = ${fence.jobId} order by checkpoint_key`).map((row) => row.checkpoint_key);
        ok(keys.join() === "batch_1,plan", `the checkpoint set is unchanged (${op}: ${keys.join()})`);
        const [{ lease_expires_at: leaseAfter, stage: stageAfter, progress_completed: progressAfter }] =
          await sql`select lease_expires_at, stage, progress_completed from lesson_generation_jobs where id = ${fence.jobId}`;
        ok(new Date(leaseAfter).getTime() === new Date(leaseBefore).getTime(), `the lease is not extended (${op})`);
        ok(stageAfter === stageBefore && progressAfter === progressBefore, `the stage and progress are unchanged (${op}: ${stageAfter} ${progressAfter})`);
      }

      // A lesson still being written (its published prefix is visible) cannot
      // be edited: the next publication would replace the edit.
      {
        const { ownerId, courseId, first } = await twoLessonCourse();
        await sql`update lessons set status = 'generating', blocks = ${sql.json([{ id: "blk_code", type: "code", language: "python", code: "print(1)" }])} where id = ${first}`;
        const refused = await courses.saveCodeBlockSource(courseId, "blk_code", { code: "print(2)", base: { code: "print(1)", language: "python" }, lessonCreatedAt: null }, ownerId);
        ok(!refused.ok && refused.reason === "lesson_generating", `an edit to a lesson being written is refused (${JSON.stringify(refused)})`);
        const [unchanged] = await sql`select blocks from lessons where id = ${first}`;
        ok(JSON.stringify(unchanged.blocks).includes("print(1)"), "the refused edit wrote nothing");
      }

      // An insertion anchored after a block lands after that block, even when
      // an earlier lesson gained blocks since the editor read the course.
      {
        const { ownerId, courseId, first, second } = await twoLessonCourse();
        await sql`update lessons set sort_key = 1, status = 'generated', blocks = ${sql.json([{ id: "a1", type: "text", content: "a1" }])} where id = ${first}`;
        await sql`update lessons set sort_key = 2, status = 'generated', blocks = ${sql.json([{ id: "b1", type: "text", content: "b1" }, { id: "b2", type: "text", content: "b2" }])} where id = ${second}`;
        // Lesson A grows (as if published) after the editor's read.
        await sql`update lessons set blocks = ${sql.json([{ id: "a1", type: "text", content: "a1" }, { id: "a2", type: "text", content: "a2" }, { id: "a3", type: "text", content: "a3" }])} where id = ${first}`;
        const inserted = await courses.insertBlock(courseId, { id: "new", type: "text", content: "new" } as never, "b1", ownerId);
        const lessonB = inserted?.lessons.find((lesson) => lesson.id === second);
        ok(lessonB?.blocks?.map((block) => block.id).join(",") === "b1,new,b2", `the block is placed after its anchor (${lessonB?.blocks?.map((block) => block.id).join(",")})`);
        let anchorConflict = "";
        try {
          await courses.insertBlock(courseId, { id: "orphan", type: "text", content: "x" } as never, "gone", ownerId);
        } catch (error) {
          anchorConflict = (error as { reason?: string }).reason ?? String(error);
        }
        ok(anchorConflict === "anchor_removed", "an anchor removed meanwhile is a conflict");
      }

      // A learner's mind map saves over the root their editor started from:
      // the block keeps its other fields; a save that arrives after a later
      // one landed (or after the map changed elsewhere) is refused; a retry
      // of a save that landed succeeds without writing again; jsonb's key
      // order is no difference; a block turned into another type is refused.
      {
        const { ownerId, courseId, first } = await twoLessonCourse();
        const original = { id: "r", topic: "Waves" };
        const a = { id: "r", topic: "Waves", children: [{ id: "a", topic: "A" }] };
        const b = { id: "r", topic: "Waves", children: [{ id: "a", topic: "A" }, { id: "b", topic: "B" }] };
        await sql`update lessons set status = 'generated', blocks = ${sql.json([
          { id: "mm", type: "mind_map", title: "Map", conceptIds: ["c1"], pedagogicalRole: "consolidate", root: original },
        ])} where id = ${first}`;
        const stored = async () => {
          const [row] = await sql`select blocks, version from lessons where id = ${first}`;
          return { block: (row.blocks as Record<string, unknown>[])[0], version: row.version as number };
        };
        const save = (root: unknown, base: unknown) => courses.saveMindMapRoot(courseId, "mm", { root: root as never, base }, ownerId);

        const before = await stored();
        const savedA = await save(a, original);
        const afterA = await stored();
        ok(savedA.ok && savedA.block.title === "Map", "the save answers with the whole block");
        ok(
          savedA.ok && savedA.lesson.id === first && savedA.lesson.version === afterA.version && afterA.version === before.version + 1
            && JSON.stringify(savedA.lesson.blocks) === JSON.stringify([afterA.block]),
          `and with its lesson as stored, one version on (${savedA.ok ? savedA.lesson.version : "-"} of ${afterA.version})`,
        );
        ok(
          afterA.block.title === "Map" && afterA.block.pedagogicalRole === "consolidate" && JSON.stringify(afterA.block.conceptIds) === '["c1"]'
            && JSON.stringify(afterA.block.root) === JSON.stringify(a),
          `the block keeps its other fields (${JSON.stringify(afterA.block)})`,
        );
        const savedB = await save(b, a);
        ok(savedB.ok, "the next save, from the root the first one stored, lands");
        const lateA = await save({ ...a, topic: "Waves (late)" }, original);
        ok(!lateA.ok && lateA.reason === "stale", `a save from an older root arriving late is refused (${JSON.stringify(lateA)})`);
        const afterB = await stored();
        ok(JSON.stringify(afterB.block.root) === JSON.stringify(b), "the later map stays");
        const retry = await save(b, a);
        ok(retry.ok && (await stored()).version === afterB.version, "a retry of a save that landed succeeds and writes nothing");
        ok(retry.ok && retry.lesson.version === afterB.version, "answering with the lesson as it stands");
        const reordered = { children: [{ topic: "B", id: "b" }, { topic: "A", id: "a" }].reverse(), topic: "Waves", id: "r" };
        const c = { ...b, topic: "Waves and tides" };
        ok((await save(c, reordered)).ok, "a base whose keys come in another order still matches");
        await sql`update lessons set blocks = ${sql.json([{ id: "mm", type: "text", content: "Now text" }])} where id = ${first}`;
        const turned = await save({ ...c, topic: "After" }, c);
        ok(!turned.ok && turned.reason === "block_changed", `a block that is no longer a mind map is refused (${JSON.stringify(turned)})`);
        ok((await stored()).block.type === "text", "and stays as it is");
      }

      // The assistant's rewrite or transformation is written only over the
      // block it was made from: a learner's save that landed while it wrote
      // is not dropped (409 block_changed); made from the block as it is
      // now, it applies.
      {
        const { ownerId, courseId, first } = await twoLessonCourse();
        const original = { id: "r", topic: "Waves" };
        await sql`update lessons set status = 'generated', blocks = ${sql.json([{ id: "mm2", type: "mind_map", title: "Map", root: original }])} where id = ${first}`;
        const blockNow = async () => (await courses.getCourse(courseId, ownerId))!.lessons.flatMap((lesson) => lesson.blocks ?? []).find((block) => block.id === "mm2")!;
        const read = await blockNow();
        const learner = { id: "r", topic: "Waves", children: [{ id: "b", topic: "Branch the learner added" }] };
        ok((await courses.saveMindMapRoot(courseId, "mm2", { root: learner as never, base: original }, ownerId)).ok, "the learner's save lands while the assistant writes");
        const explanation = { id: "mm2", type: "text", content: "Written from the map as it was" } as never;
        let conflict = "";
        try {
          await courses.updateBlock(courseId, "mm2", explanation, ownerId, read);
        } catch (error) {
          conflict = (error as { reason?: string }).reason ?? String(error);
        }
        ok(conflict === "block_changed", `the transformation made from the older map is refused (${conflict})`);
        const kept = await blockNow();
        ok(kept.type === "mind_map" && JSON.stringify((kept as { root: unknown }).root) === JSON.stringify(learner), "the learner's branch stays");
        const updated = await courses.updateBlock(courseId, "mm2", explanation, ownerId, kept);
        ok(updated.lessons.flatMap((lesson) => lesson.blocks ?? []).find((block) => block.id === "mm2")?.type === "text", "made from the map as it is now, it applies");
        // A block removed while the assistant wrote is not found (404), not a failure.
        await sql`update lessons set blocks = ${sql.json([])} where id = ${first}`;
        let missing = "";
        try {
          await courses.updateBlock(courseId, "mm2", explanation, ownerId, kept);
        } catch (error) {
          missing = error instanceof CourseResourceNotFoundError ? error.resource : String(error);
        }
        ok(missing === "block", `a block removed meanwhile is not found (${missing})`);
      }

      // A learner's code saves over the source and language their editor
      // started from, in either order with the assistant's rewrite: a save
      // arriving after a rewrite (or a later save) is refused and writes
      // nothing; a rewrite made from code older than a save that landed is
      // refused; a retry of a save that landed succeeds without writing.
      {
        const { ownerId, courseId, first } = await twoLessonCourse();
        const block = { id: "code", type: "code", title: "Loop", language: "python", explanation: "Run it", code: "print(1)" };
        await sql`update lessons set status = 'generated', blocks = ${sql.json([block])} where id = ${first}`;
        const stored = async () => {
          const [row] = await sql`select blocks, version from lessons where id = ${first}`;
          return { block: (row.blocks as Record<string, unknown>[])[0], version: row.version as number };
        };
        const creation = (await courses.getCourse(courseId, ownerId))!.lessons.find((lesson) => lesson.id === first)!.createdAt;
        const save = (code: string, base: { code: string; language: string }) => courses.saveCodeBlockSource(courseId, "code", { code, base, lessonCreatedAt: creation }, ownerId);
        const py = (code: string) => ({ code, language: "python" });

        const first1 = await save("print(2)", py("print(1)"));
        const after1 = await stored();
        ok(first1.ok && after1.block.code === "print(2)" && after1.block.originalCode === "print(1)", "a save lands and keeps the original");
        ok(first1.ok && first1.lesson.version === after1.version && first1.block.title === "Loop", "answering with the block and its lesson as stored");
        const retry = await save("print(2)", py("print(1)"));
        ok(retry.ok && (await stored()).version === after1.version, "a retry of a save that landed succeeds and writes nothing");
        ok(!(await save("print(3)", py("print(1)"))).ok, "a save from older code is refused");
        ok((await stored()).block.code === "print(2)", "the saved code stays");

        // The assistant rewrites it in another language; a learner save made
        // from the Python before arrives after.
        const before = (await courses.getCourse(courseId, ownerId))!.lessons.flatMap((lesson) => lesson.blocks ?? []).find((entry) => entry.id === "code")!;
        await courses.updateBlock(courseId, "code", { ...block, language: "javascript", code: "console.log(2)" } as never, ownerId, before);
        const late = await save("print(4)", py("print(2)"));
        ok(!late.ok && late.reason === "stale", `a learner save arriving after the rewrite is refused (${JSON.stringify(late)})`);
        const rewritten = await stored();
        ok(rewritten.block.language === "javascript" && rewritten.block.code === "console.log(2)", "the rewrite stays");
        ok(!late.ok && late.reason === "stale" && late.lesson.version === rewritten.version
          && late.lesson.blocks?.some((entry) => entry.id === "code" && (entry as { code?: string }).code === "console.log(2)"),
          "a refusal carries the lesson as it is now");
        const js = (code: string) => ({ code, language: "javascript" });
        ok((await save("console.log(2)", js("anything"))).ok, "code already stored as given is a success whatever its base source");
        const heldInAnotherLanguage = await save("console.log(2)", py("print(2)"));
        ok(!heldInAnotherLanguage.ok && heldInAnotherLanguage.reason === "stale", "the same source in another language does not hold a save");
        const sameSourceOtherLanguage = await save("console.log(3)", py("console.log(2)"));
        ok(!sameSourceOtherLanguage.ok && sameSourceOtherLanguage.reason === "stale", "the same source in another language is not the base");

        // The other order: the learner's save lands first, then the rewrite made from the code before it.
        const read = (await courses.getCourse(courseId, ownerId))!.lessons.flatMap((lesson) => lesson.blocks ?? []).find((entry) => entry.id === "code")!;
        ok((await save("console.log(5)", { code: "console.log(2)", language: "javascript" })).ok, "a learner save from the rewrite lands");
        let conflict = "";
        try {
          await courses.updateBlock(courseId, "code", { ...block, code: "print('rewrite')" } as never, ownerId, read);
        } catch (error) {
          conflict = (error as { reason?: string }).reason ?? String(error);
        }
        ok(conflict === "block_changed", `a rewrite made from code older than the learner's save is refused (${conflict})`);
        ok((await stored()).block.code === "console.log(5)", "the learner's code stays");
        await sql`update lessons set blocks = ${sql.json([{ id: "code", type: "text", content: "Now text" }])} where id = ${first}`;
        const turned = await save("x", { code: "console.log(5)", language: "javascript" });
        ok(!turned.ok && turned.reason === "block_changed", "a block that is no longer code is refused");
        ok(!(await courses.saveCodeBlockSource(courseId, "missing", { code: "x", base: py("y"), lessonCreatedAt: creation }, ownerId)).ok, "a missing block is not found");

        // A lesson removed and created again keeps its ids: a save made in
        // the old creation neither lands in the new one nor counts as held.
        await sql`update lessons set blocks = ${sql.json([block])} where id = ${first}`;
        const created = (await courses.getCourse(courseId, ownerId))!.lessons.find((lesson) => lesson.id === first)!.createdAt;
        const inCreation = (code: string, base: { code: string; language: string }, lessonCreatedAt: number) =>
          courses.saveCodeBlockSource(courseId, "code", { code, base, lessonCreatedAt }, ownerId);
        const other = await inCreation("print(9)", py("print(1)"), created - 1000);
        ok(!other.ok && other.reason === "stale" && other.lesson.createdAt === created, `a save from another creation is refused with the lesson (${JSON.stringify(other)})`);
        const heldElsewhere = await inCreation("print(1)", py("print(0)"), created - 1000);
        ok(!heldElsewhere.ok && heldElsewhere.reason === "stale", "code the new creation happens to hold is not a save from the old one");
        ok((await stored()).block.code === "print(1)", "the new creation's code stays");
        // A reader that does not name the creation (opened before saves
        // named it) is refused with the lesson, even for code it holds.
        const unnamed = await courses.saveCodeBlockSource(courseId, "code", { code: "print(9)", base: py("print(1)"), lessonCreatedAt: null }, ownerId);
        ok(!unnamed.ok && unnamed.reason === "stale" && unnamed.lesson.createdAt === created, `a save naming no creation is refused with the lesson (${JSON.stringify(unnamed)})`);
        const unnamedHeld = await courses.saveCodeBlockSource(courseId, "code", { code: "print(1)", base: py("print(0)"), lessonCreatedAt: null }, ownerId);
        ok(!unnamedHeld.ok && unnamedHeld.reason === "stale", "nor is code the lesson holds counted as its save");
        ok((await stored()).block.code === "print(1)", "the unnamed saves wrote nothing");
        ok((await inCreation("print(9)", py("print(1)"), created)).ok, "a save from the same creation lands");
      }

      // Adding or removing a lesson raises the course's version, and a course
      // is read with its lessons at one moment, so the reader can tell which
      // of two snapshots has the newer lesson list.
      {
        const { ownerId, courseId, first, second } = await twoLessonCourse();
        const courseVersion = async () => ((await sql`select version from courses where id = ${courseId}`)[0].version as number);
        const start = await courseVersion();
        const remediation = { id: `rem_${courseId}`, courseId, ownerId, topicId: null, title: "Again", role: "remediation" as const, sortKey: 1.5 };
        await courses.insertPlannedLesson(remediation);
        const added = await courseVersion();
        ok(added > start, `adding a lesson raises the course version (${start} -> ${added})`);
        await courses.insertPlannedLesson(remediation);
        ok((await courseVersion()) === added, "inserting a lesson already there leaves it");
        const snapshot = (await courses.getCourse(courseId, ownerId))!;
        ok(snapshot.version === added && snapshot.lessons.some((lesson) => lesson.id === remediation.id), "a snapshot's version matches its lessons");

        // A folder rebuild removes the lessons not written yet whose material
        // is gone; the generated lesson stays, so does the course.
        const { reconcileFolderCourses } = await import("../src/lib/materials/folder-course-reconcile");
        const graphId = `gen_test_${courseId}`;
        await sql`update courses set graph_id = ${graphId} where id = ${courseId}`;
        await sql`update lessons set status = 'generated', blocks = ${sql.json([{ id: "t", type: "text", content: "kept" }])}, concept_ids = ${sql.json([])}, topic_id = null where id = ${first}`;
        await sql`update lessons set status = 'planned', concept_ids = ${sql.json([])}, topic_id = null where id in ${sql([second, remediation.id])}`;
        const result = await reconcileFolderCourses(getDb(), ownerId, { graphId, subject: "Test", topics: [] } as never);
        ok(result.removed === 2 && result.remaining.includes(courseId), `the rebuild removes the planned lessons (${JSON.stringify(result)})`);
        const removed = await courseVersion();
        ok(removed > added, `removing lessons raises the course version (${added} -> ${removed})`);
        const after = (await courses.getCourse(courseId, ownerId))!;
        ok(after.version === removed && after.lessons.map((lesson) => lesson.id).join() === first, "the snapshot after has the lesson left");
      }

      // Every write of a lesson's blocks or status raises its version, so the
      // reader can tell the newer of two copies.
      {
        const { ownerId, courseId, first } = await twoLessonCourse();
        const version = async () => ((await sql`select version from lessons where id = ${first}`)[0].version as number);
        const steps: string[] = [];
        let last = await version();
        const expectRaised = async (step: string) => {
          const now = await version();
          if (!(now > last)) steps.push(`${step}: ${last} -> ${now}`);
          last = now;
        };
        await store.enqueueLessonGenerationJob({ ownerId, courseId, lessonId: first });
        await expectRaised("enqueue");
        const fence = await claimFor(first, "ver_1");
        ok((await store.publishPartialLessonBlocks(fence, { blocks: [{ id: "p1", type: "text", content: "prefix" }] as never })).ok, "a prefix is published");
        await expectRaised("prefix");
        await store.publishLessonAndCompleteJob(fence, { title: "A", blocks: [{ id: "t1", type: "text", content: "done" }] as never, estimatedMinutes: 5 });
        await expectRaised("publish");
        // A lesson whose job fails for good goes back to planned.
        const { second } = { second: (await twoLessonCourse()).first };
        const secondVersion = async () => ((await sql`select version from lessons where id = ${second}`)[0].version as number);
        const fresh = await secondVersion();
        const { ownerId: o2, courseId: c2 } = (await sql`select owner_id as "ownerId", course_id as "courseId" from lessons where id = ${second}`)[0] as { ownerId: string; courseId: string };
        await store.enqueueLessonGenerationJob({ ownerId: o2, courseId: c2, lessonId: second });
        const queued = await secondVersion();
        const failing = await claimFor(second, "ver_2");
        await store.failLessonGenerationJob(failing, { error: "boom", category: "writer", retryable: false });
        const [reset] = await sql`select status, version from lessons where id = ${second}`;
        if (!(queued > fresh)) steps.push(`enqueue: ${fresh} -> ${queued}`);
        if (!(reset.status === "planned" && reset.version > queued)) steps.push(`fail: ${queued} -> ${reset.version} (${reset.status})`);
        ok(steps.length === 0, `each write raises the version (${steps.join("; ")})`);
      }

      // Publication racing archive of the same course: both apply, no deadlock.
      {
        let failures = 0;
        for (let round = 0; round < 6; round += 1) {
          const { ownerId, courseId, first } = await twoLessonCourse();
          await store.enqueueLessonGenerationJob({ ownerId, courseId, lessonId: first });
          const fence = await claimFor(first, `arch_${round}`);
          const results = await Promise.allSettled([
            store.publishLessonAndCompleteJob(fence, { title: "A", blocks: [], estimatedMinutes: 5 }),
            courses.archiveCourse(courseId, ownerId),
            courses.removeBlock(courseId, "missing", ownerId),
          ]);
          const [course] = await sql`select archived_at from courses where id = ${courseId}`;
          const [lesson] = await sql`select status from lessons where id = ${first}`;
          if (results.some((result) => result.status === "rejected") || !course.archived_at || lesson.status !== "generated") failures += 1;
        }
        ok(failures === 0, `publication, archive and edits of one course never deadlock or undo each other (${failures})`);
      }
    }

  } finally {
    await teardownTestDb(sql);
  }

  finish(NAME);
}

main().catch((error) => {
  process.stderr.write(`${error}\n`);
  process.exit(1);
});
