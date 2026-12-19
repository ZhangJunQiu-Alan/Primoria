import { randomBytes } from "node:crypto";
import { and, eq, inArray, sql } from "drizzle-orm";
import { getDb, hasDatabaseUrl, type DbOrTx } from "../db/client";
import { scheduleJobRun } from "../jobs/dispatch";
import { CourseResourceNotFoundError } from "./errors";
import { lockCourse } from "./store";
import { currentGroundingKey } from "./lesson-grounding";
import { courseGraphTeachable } from "../materials/folder-graph-teachable";
import { courses as coursesTable, lessons as lessonsTable, lessonGenerationCheckpoints, lessonGenerationJobs } from "../db/schema";
import type { CourseBlock } from "./types";
import { assertPersistableCourseBlocks } from "./mermaid-validation";
import type { CheckpointVersions } from "../ai/course-generation/versions";
import type { GenerationErrorCategory } from "../ai/course-generation/generation-errors";

// Recoverable lesson-generation job store (engineering doc §5–§10). Every worker
// mutation is fenced by the active (status=running, lease_owner, lease_token,
// unexpired-lease) tuple so a worker that lost its lease can never publish.
// Lease comparisons use database time, never application process time.

export type LessonGenerationJobStatus = "queued" | "running" | "completed" | "failed";

export type LessonGenerationStage =
  | "queued"
  | "planning"
  | "writing"
  | "imaging"
  | "validating"
  | "saving"
  | "completed"
  | "failed";

export type LessonGenerationJob = {
  id: string;
  ownerId: string;
  courseId: string;
  lessonId: string;
  status: LessonGenerationJobStatus;
  stage: LessonGenerationStage;
  attempts: number;
  maxAttempts: number;
  sliceCount: number;
  progressCompleted: number;
  progressTotal: number;
  leaseOwner: string | null;
  leaseToken: string | null;
  leaseExpiresAt: number | null;
  heartbeatAt: number | null;
  lastError: string | null;
  errorCategory: string | null;
  startedAt: number | null;
  completedAt: number | null;
  createdAt: number;
  updatedAt: number;
};

/** Owner-facing projection (doc §5): never exposes ownerId, lease internals, or
 * checkpoint payloads. */
export type LessonGenerationJobSummary = {
  id: string;
  courseId: string;
  lessonId: string;
  status: LessonGenerationJobStatus;
  stage: LessonGenerationStage;
  attempts: number;
  maxAttempts: number;
  progressCompleted: number;
  progressTotal: number;
  lastError: string | null;
  createdAt: number;
  updatedAt: number;
};

export type LessonGenerationClaim = {
  job: LessonGenerationJob;
  workerId: string;
  leaseToken: string;
  leaseExpiresAt: number;
};

export type EnqueueLessonGenerationJobInput = {
  ownerId: string;
  courseId: string;
  lessonId: string;
};

export type EnqueueLessonGenerationJobResult =
  | { kind: "queued" | "running" | "retried"; job: LessonGenerationJob }
  | { kind: "already_generated"; job: LessonGenerationJob | null };

export type LessonGenerationCheckpoint = {
  checkpointKey: string;
  kind: "plan" | "batch";
  payload: unknown;
  versions: CheckpointVersions;
};

// A slice runs inside one serverless invocation (at most a few minutes), so a
// short lease lets a killed invocation's job be reclaimed quickly.
export const LEASE_DURATION_MS = 2 * 60_000;
export const HEARTBEAT_INTERVAL_MS = 30_000;
export const MAX_WORKER_ATTEMPTS = 2;
/** Upper bound on time-budget slices for one generation before it fails. */
export const MAX_LESSON_SLICES = 12;
const LEASE_SECONDS = LEASE_DURATION_MS / 1_000;

// Lease expiry is always derived from database time (doc §7.1).
// From the moment of the write, not the transaction's start (see renewLessonGenerationLease).
const leaseExpiryExpr = sql.raw(`clock_timestamp() + interval '${LEASE_SECONDS} seconds'`);

function randomId(prefix: string) {
  return `${prefix}_${randomBytes(9).toString("base64url")}${Date.now().toString(36)}`;
}

function newLeaseToken() {
  return randomBytes(24).toString("base64url");
}

function requireDatabase() {
  if (!hasDatabaseUrl()) throw new Error("DATABASE_URL is not configured. Lesson generation jobs require Postgres.");
}

// ── Enqueue ────────────────────────────────────────────────────────────────

/** Idempotently enqueue (or manually retry) a lesson job (doc §6). Runs in a
 * transaction that locks and ownership-validates the lesson. */
export async function enqueueLessonGenerationJob(
  input: EnqueueLessonGenerationJobInput,
  db?: DbOrTx,
): Promise<EnqueueLessonGenerationJobResult> {
  requireDatabase();
  const { ownerId, courseId, lessonId } = input;
  if (!ownerId || !courseId || !lessonId) throw new Error("ownerId, courseId and lessonId are required to enqueue a lesson job.");

  const run = async (tx: DbOrTx): Promise<EnqueueLessonGenerationJobResult> => {
    // The course before the lesson (see lockCourse).
    if (!(await lockCourse(tx, courseId, ownerId))) throw new CourseResourceNotFoundError("course");
    const lessonRows = await tx.select().from(lessonsTable).where(eq(lessonsTable.id, lessonId)).for("update");
    const lesson = lessonRows[0];
    if (!lesson || lesson.ownerId !== ownerId || lesson.courseId !== courseId) {
      throw new CourseResourceNotFoundError("lesson");
    }

    // The lesson lock serializes enqueue/retry callers. Active jobs are read-only
    // here; locking them would invert the worker's job → lesson publish order.
    const existingRows = await tx.select().from(lessonGenerationJobs).where(eq(lessonGenerationJobs.lessonId, lessonId));
    const existing = existingRows[0] ? rowToJob(existingRows[0]) : null;

    if (lesson.status === "generated") {
      return { kind: "already_generated", job: existing };
    }

    if (existing && (existing.status === "queued" || existing.status === "running")) {
      return { kind: existing.status, job: existing };
    }

    // A subject folder with no lecture left teaches nothing new: its graph is
    // kept only so generated lessons resolve (see folder-graph-teachable.ts).
    if (!(await courseGraphTeachable(tx, { courseId, ownerId }))) throw new CourseResourceNotFoundError("lesson");

    const now = new Date();

    if (existing && existing.status === "failed") {
      // Manual retry: reuse the row, reset the attempt budget, clear visible
      // error and lease fields, preserve compatible checkpoints (doc §6/§10.5).
      const rows = await tx
        .update(lessonGenerationJobs)
        .set({
          status: "queued",
          stage: "queued",
          attempts: 0,
          sliceCount: 0,
          progressCompleted: 0,
          progressTotal: 0,
          leaseOwner: null,
          leaseToken: null,
          leaseExpiresAt: null,
          heartbeatAt: null,
          lastError: null,
          errorCategory: null,
          completedAt: null,
          updatedAt: now,
        })
        .where(eq(lessonGenerationJobs.id, existing.id))
        .returning();
      await tx.update(lessonsTable).set({ status: "generating", version: sql`${lessonsTable.version} + 1`, updatedAt: now }).where(eq(lessonsTable.id, lessonId));
      return { kind: "retried", job: rowToJob(rows[0]) };
    }

    const rows = await tx
      .insert(lessonGenerationJobs)
      .values({
        id: randomId("ljob"),
        ownerId,
        courseId,
        lessonId,
        status: "queued",
        stage: "queued",
        attempts: 0,
        maxAttempts: MAX_WORKER_ATTEMPTS,
        progressCompleted: 0,
        progressTotal: 0,
        createdAt: now,
        updatedAt: now,
      })
      .returning();
    await tx.update(lessonsTable).set({ status: "generating", version: sql`${lessonsTable.version} + 1`, updatedAt: now }).where(eq(lessonsTable.id, lessonId));
    return { kind: "queued", job: rowToJob(rows[0]) };
  };
  const result = await (db ? run(db) : getDb().transaction(run));
  // Start the executor once this request has responded (the enqueue has committed).
  if (result.kind === "queued" || result.kind === "retried") scheduleJobRun("lessonGeneration", "enqueue");
  return result;
}

// ── Claim & lease ────────────────────────────────────────────────────────────

export async function failExhaustedLessonGenerationJobs(): Promise<void> {
  requireDatabase();
  // Fail any expired jobs that have exhausted their retry budget, one per
  // transaction: course first (see lockCourse), then the job, re-checked
  // against the clock, then its lesson.
  const candidates = await getDb()
    .select({ id: lessonGenerationJobs.id, courseId: lessonGenerationJobs.courseId })
    .from(lessonGenerationJobs)
    .where(
      and(
        eq(lessonGenerationJobs.status, "running"),
        sql`${lessonGenerationJobs.leaseExpiresAt} < now()`,
        sql`${lessonGenerationJobs.attempts} >= ${lessonGenerationJobs.maxAttempts}`,
      ),
    )
    .limit(100);
  for (const candidate of candidates) {
    await getDb().transaction(async (tx) => {
      await lockCourse(tx, candidate.courseId, null);
      const [job] = await tx
        .select({ id: lessonGenerationJobs.id, lessonId: lessonGenerationJobs.lessonId })
        .from(lessonGenerationJobs)
        .where(
          and(
            eq(lessonGenerationJobs.id, candidate.id),
            eq(lessonGenerationJobs.status, "running"),
            sql`${lessonGenerationJobs.leaseExpiresAt} < clock_timestamp()`,
            sql`${lessonGenerationJobs.attempts} >= ${lessonGenerationJobs.maxAttempts}`,
          ),
        )
        .for("update");
      if (!job) return;
      const now = new Date();
      await tx
        .update(lessonGenerationJobs)
        .set({
          status: "failed",
          stage: "failed",
          lastError: "Lease expired and attempts exhausted.",
          errorCategory: "lease_lost",
          leaseOwner: null,
          leaseToken: null,
          leaseExpiresAt: null,
          completedAt: now,
          updatedAt: now,
        })
        .where(eq(lessonGenerationJobs.id, job.id));
      await tx
        .update(lessonsTable)
        .set({ status: "planned", blocks: null, version: sql`${lessonsTable.version} + 1`, updatedAt: now })
        .where(and(eq(lessonsTable.id, job.lessonId), eq(lessonsTable.status, "generating")));
    });
  }
}

export async function claimNextLessonGenerationJob(
  { workerId, expireExhausted = true }: { workerId: string; expireExhausted?: boolean },
): Promise<LessonGenerationClaim | undefined> {
  requireDatabase();
  if (expireExhausted) await failExhaustedLessonGenerationJobs();

  const leaseToken = newLeaseToken();
  const result = await getDb().execute(sql`
    with candidate as (
      select id
      from lesson_generation_jobs
      where status = 'queued'
        or (
          status = 'running'
          and lease_expires_at is not null
          and lease_expires_at < now()
          and attempts < max_attempts
        )
      order by created_at asc
      for update skip locked
      limit 1
    )
    update lesson_generation_jobs as job
    set
      status = 'running',
      attempts = job.attempts + 1,
      -- Reclaiming an expired lease starts a new attempt with its own slice
      -- allowance; a queued continuation keeps the count.
      slice_count = case when job.status = 'running' then 0 else job.slice_count end,
      lease_owner = ${workerId},
      lease_token = ${leaseToken},
      lease_expires_at = now() + interval '${sql.raw(String(LEASE_SECONDS))} seconds',
      heartbeat_at = now(),
      started_at = coalesce(job.started_at, now()),
      updated_at = now()
    from candidate
    where job.id = candidate.id
    returning job.*
  `);
  const row = rowsFromResult(result).map(rawRowToJob)[0];
  if (!row) return undefined;
  return { job: row, workerId, leaseToken, leaseExpiresAt: row.leaseExpiresAt ?? Date.now() + LEASE_DURATION_MS };
}

/** Renew the lease (doc §7.2). Returns true only when the fenced row updated.
 * The lease is checked once the row is locked and extended from that moment
 * (see lockFencedJob): a renewal that waited past expiry renews nothing. */
export async function renewLessonGenerationLease(jobId: string, workerId: string, leaseToken: string): Promise<boolean> {
  requireDatabase();
  return getDb().transaction(async (tx) => {
    if (!(await lockFencedJob(tx, { jobId, workerId, leaseToken }))) return false;
    await tx
      .update(lessonGenerationJobs)
      .set({
        leaseExpiresAt: leaseExpiryExpr,
        heartbeatAt: sql`clock_timestamp()`,
        updatedAt: sql`clock_timestamp()`,
      })
      .where(eq(lessonGenerationJobs.id, jobId));
    return true;
  });
}

// ── Fenced worker mutations ──────────────────────────────────────────────────

type Fence = { jobId: string; workerId: string; leaseToken: string };

function fencedWhere({ jobId, workerId, leaseToken }: Fence) {
  return and(
    eq(lessonGenerationJobs.id, jobId),
    eq(lessonGenerationJobs.status, "running"),
    eq(lessonGenerationJobs.leaseOwner, workerId),
    eq(lessonGenerationJobs.leaseToken, leaseToken),
    sql`${lessonGenerationJobs.leaseExpiresAt} > now()`,
  );
}

/** For a worker transaction that changes its job and its lesson: the course
 * first (see lockCourse), then the fenced job (see lockFencedJob). */
async function lockCourseThenFencedJob(tx: DbOrTx, fence: Fence) {
  const [target] = await tx
    .select({ courseId: lessonGenerationJobs.courseId })
    .from(lessonGenerationJobs)
    .where(eq(lessonGenerationJobs.id, fence.jobId));
  if (!target) return undefined;
  await lockCourse(tx, target.courseId, null);
  return lockFencedJob(tx, fence);
}

/** The fenced job row, locked, with its lease checked against the clock once
 * the lock is held: waiting for a lock may outlast the lease, and a condition
 * in the locking query itself can be decided before that wait (a row only
 * locked, not changed, by the other transaction is not re-checked). */
async function lockFencedJob(tx: DbOrTx, fence: Fence) {
  const [job] = await tx.select().from(lessonGenerationJobs).where(fencedWhere(fence)).for("update");
  if (!job) return undefined;
  const live = rowsFromResult(
    await tx.execute(sql`select lease_expires_at > clock_timestamp() as live from lesson_generation_jobs where id = ${job.id}`),
  );
  return live[0]?.live === true ? job : undefined;
}

/** Fenced stage / progress write (doc §7.3). */
export async function updateLessonGenerationStage(
  fence: Fence,
  patch: { stage?: LessonGenerationStage; progressCompleted?: number; progressTotal?: number },
): Promise<boolean> {
  requireDatabase();
  const set: Record<string, unknown> = { updatedAt: sql`now()` };
  if (patch.stage !== undefined) set.stage = patch.stage;
  if (patch.progressCompleted !== undefined) set.progressCompleted = patch.progressCompleted;
  if (patch.progressTotal !== undefined) set.progressTotal = patch.progressTotal;
  return getDb().transaction(async (tx) => {
    if (!(await lockFencedJob(tx, fence))) return false;
    await tx.update(lessonGenerationJobs).set(set).where(eq(lessonGenerationJobs.id, fence.jobId));
    return true;
  });
}

/** Fenced atomic progress increment (doc §9.3). */
export async function incrementLessonGenerationProgress(fence: Fence): Promise<boolean> {
  requireDatabase();
  return getDb().transaction(async (tx) => {
    if (!(await lockFencedJob(tx, fence))) return false;
    await tx
      .update(lessonGenerationJobs)
      .set({ progressCompleted: sql`${lessonGenerationJobs.progressCompleted} + 1`, updatedAt: sql`now()` })
      .where(eq(lessonGenerationJobs.id, fence.jobId));
    return true;
  });
}

// ── Checkpoints ──────────────────────────────────────────────────────────────

/** Idempotent fenced checkpoint upsert (doc §9.3). The active lease is verified
 * (lockFencedJob) in the same transaction before the write. */
export async function upsertLessonGenerationCheckpoint(
  fence: Fence,
  checkpoint: { checkpointKey: string; kind: "plan" | "batch"; payload: unknown; versions: CheckpointVersions },
): Promise<boolean> {
  requireDatabase();
  return getDb().transaction(async (tx) => {
    if (!(await lockFencedJob(tx, fence))) return false;
    const now = new Date();
    await tx
      .insert(lessonGenerationCheckpoints)
      .values({
        id: randomId("lck"),
        jobId: fence.jobId,
        checkpointKey: checkpoint.checkpointKey,
        kind: checkpoint.kind,
        payload: checkpoint.payload as object,
        irVersion: checkpoint.versions.irVersion,
        promptVersion: checkpoint.versions.promptVersion,
        compilerVersion: checkpoint.versions.compilerVersion,
        grounding: checkpoint.versions.grounding ?? null,
        createdAt: now,
        updatedAt: now,
      })
      .onConflictDoUpdate({
        target: [lessonGenerationCheckpoints.jobId, lessonGenerationCheckpoints.checkpointKey],
        set: {
          kind: checkpoint.kind,
          payload: checkpoint.payload as object,
          irVersion: checkpoint.versions.irVersion,
          promptVersion: checkpoint.versions.promptVersion,
          compilerVersion: checkpoint.versions.compilerVersion,
          grounding: checkpoint.versions.grounding ?? null,
          updatedAt: now,
        },
      });
    return true;
  });
}

/** Read all checkpoints for a job (read-only, not fenced). */
export async function loadLessonGenerationCheckpoints(jobId: string): Promise<LessonGenerationCheckpoint[]> {
  requireDatabase();
  const rows = await getDb().select().from(lessonGenerationCheckpoints).where(eq(lessonGenerationCheckpoints.jobId, jobId));
  return rows.map((row) => ({
    checkpointKey: row.checkpointKey,
    kind: row.kind as "plan" | "batch",
    payload: row.payload,
    versions: {
      irVersion: row.irVersion,
      promptVersion: row.promptVersion,
      compilerVersion: row.compilerVersion,
      ...(row.grounding !== null ? { grounding: row.grounding } : {}),
    },
  }));
}

/** Fenced deletion of specific checkpoint keys (doc §9.2/§9.4). */
export async function deleteLessonGenerationCheckpoints(fence: Fence, checkpointKeys: string[]): Promise<boolean> {
  requireDatabase();
  if (checkpointKeys.length === 0) return true;
  return getDb().transaction(async (tx) => {
    if (!(await lockFencedJob(tx, fence))) return false;
    await tx
      .delete(lessonGenerationCheckpoints)
      .where(
        and(
          eq(lessonGenerationCheckpoints.jobId, fence.jobId),
          inArray(lessonGenerationCheckpoints.checkpointKey, checkpointKeys),
        ),
      );
    return true;
  });
}

/** Fenced deletion of all batch checkpoints, keeping the plan (doc §9.4). */
export async function deleteLessonGenerationBatchCheckpoints(fence: Fence): Promise<boolean> {
  requireDatabase();
  return getDb().transaction(async (tx) => {
    if (!(await lockFencedJob(tx, fence))) return false;
    await tx
      .delete(lessonGenerationCheckpoints)
      .where(and(eq(lessonGenerationCheckpoints.jobId, fence.jobId), eq(lessonGenerationCheckpoints.kind, "batch")));
    return true;
  });
}

/** Fenced deletion of the plan checkpoint and all dependent batch checkpoints,
 * forcing a fresh planner call on the next attempt (doc §9.2). */
export async function deleteLessonGenerationPlanAndDependents(fence: Fence): Promise<boolean> {
  requireDatabase();
  return getDb().transaction(async (tx) => {
    if (!(await lockFencedJob(tx, fence))) return false;
    await tx.delete(lessonGenerationCheckpoints).where(eq(lessonGenerationCheckpoints.jobId, fence.jobId));
    return true;
  });
}

// ── Fail / retry ─────────────────────────────────────────────────────────────

export type FailLessonGenerationJobResult = { ok: false } | { ok: true; status: "queued" | "failed" };

/** Fenced failure transition (doc §10.3/§10.4). Retryable failures with budget
 * left requeue (lesson stays generating); otherwise the job fails permanently
 * and the lesson returns to planned. */
export async function failLessonGenerationJob(
  fence: Fence,
  failure: { error: string; category: GenerationErrorCategory; retryable: boolean },
): Promise<FailLessonGenerationJobResult> {
  requireDatabase();
  return getDb().transaction(async (tx) => {
    const job = await lockCourseThenFencedJob(tx, fence);
    if (!job) return { ok: false };

    const now = new Date();
    const lastError = failure.error.slice(0, 1_000);
    const willRetry = failure.retryable && job.attempts < job.maxAttempts;

    if (willRetry) {
      await tx
        .update(lessonGenerationJobs)
        .set({
          status: "queued",
          stage: "queued",
          // The slice cap is per attempt: a new attempt gets its full share.
          sliceCount: 0,
          lastError,
          errorCategory: failure.category,
          leaseOwner: null,
          leaseToken: null,
          leaseExpiresAt: null,
          updatedAt: now,
        })
        .where(eq(lessonGenerationJobs.id, job.id));
      return { ok: true, status: "queued" };
    }

    await tx
      .update(lessonGenerationJobs)
      .set({
        status: "failed",
        stage: "failed",
        lastError,
        errorCategory: failure.category,
        leaseOwner: null,
        leaseToken: null,
        leaseExpiresAt: null,
        completedAt: now,
        updatedAt: now,
      })
      .where(eq(lessonGenerationJobs.id, job.id));
    // Only reset the lesson if it still exists and is mid-generation.
    await tx
      .update(lessonsTable)
      .set({ status: "planned", blocks: null, version: sql`${lessonsTable.version} + 1`, updatedAt: now })
      .where(and(eq(lessonsTable.id, job.lessonId), eq(lessonsTable.status, "generating")));
    return { ok: true, status: "failed" };
  });
}

// ── Yield (time budget) ──────────────────────────────────────────────────────

export type YieldLessonGenerationJobResult = { ok: false } | { ok: true; status: "queued" | "failed" };

/** Fenced yield: the executor's time budget ran out mid-generation. Returns the
 * job to the queue with its stage, progress and checkpoints intact and without
 * consuming an attempt, so the next slice resumes where this one stopped. After
 * MAX_LESSON_SLICES slices the job fails and the lesson returns to planned. */
export async function yieldLessonGenerationJob(fence: Fence): Promise<YieldLessonGenerationJobResult> {
  requireDatabase();
  return getDb().transaction(async (tx) => {
    const job = await lockCourseThenFencedJob(tx, fence);
    if (!job) return { ok: false };

    const now = new Date();
    if (job.sliceCount + 1 >= MAX_LESSON_SLICES) {
      await tx
        .update(lessonGenerationJobs)
        .set({
          status: "failed",
          stage: "failed",
          sliceCount: job.sliceCount + 1,
          lastError: `Lesson generation did not finish within ${MAX_LESSON_SLICES} time slices.`,
          errorCategory: "budget",
          leaseOwner: null,
          leaseToken: null,
          leaseExpiresAt: null,
          completedAt: now,
          updatedAt: now,
        })
        .where(eq(lessonGenerationJobs.id, job.id));
      await tx
        .update(lessonsTable)
        .set({ status: "planned", blocks: null, version: sql`${lessonsTable.version} + 1`, updatedAt: now })
        .where(and(eq(lessonsTable.id, job.lessonId), eq(lessonsTable.status, "generating")));
      return { ok: true, status: "failed" };
    }

    await tx
      .update(lessonGenerationJobs)
      .set({
        status: "queued",
        attempts: sql`greatest(${lessonGenerationJobs.attempts} - 1, 0)`,
        sliceCount: job.sliceCount + 1,
        leaseOwner: null,
        leaseToken: null,
        leaseExpiresAt: null,
        heartbeatAt: null,
        updatedAt: now,
      })
      .where(eq(lessonGenerationJobs.id, job.id));
    return { ok: true, status: "queued" };
  });
}

// ── Atomic publish ───────────────────────────────────────────────────────────

export type PublishLessonInput = {
  title: string;
  blocks: CourseBlock[];
  estimatedMinutes: number;
  /** The grounding the lesson was written from (lesson-grounding.ts): the
   * publication is refused when the lesson's grounding is another now. */
  groundingKey?: string;
};

/** Atomic publish (doc §9.5): fence-verify, publish the complete lesson, update
 * course minutes, and complete the job in one transaction. A stale worker (token
 * mismatch or expired lease) gets ok:false and writes nothing. */
export async function publishLessonAndCompleteJob(
  fence: Fence,
  lesson: PublishLessonInput,
): Promise<{ ok: boolean; reason?: "grounding_changed" }> {
  requireDatabase();
  // Block Writer validates before checkpointing so invalid DSL normally gets a
  // targeted repair. This final guard protects resumed and alternate paths.
  await assertPersistableCourseBlocks(lesson.blocks);
  return getDb().transaction(async (tx) => {
    // Lock order: course, then job, then lesson (course edits lock the course
    // before its lessons). Holding the course also serializes the publications
    // of one course, so each sums the minutes of every lesson published before.
    const [target] = await tx.select({ courseId: lessonGenerationJobs.courseId }).from(lessonGenerationJobs).where(eq(lessonGenerationJobs.id, fence.jobId));
    if (!target) return { ok: false };
    await tx.select({ id: coursesTable.id }).from(coursesTable).where(eq(coursesTable.id, target.courseId)).for("update");
    // The lease against the clock once the job is locked: waiting for the
    // course or the job may have outlasted it.
    const job = await lockFencedJob(tx, fence);
    if (!job) return { ok: false };

    const lessonRows = await tx.select().from(lessonsTable).where(eq(lessonsTable.id, job.lessonId)).for("update");
    const lessonRow = lessonRows[0];
    if (!lessonRow) return { ok: false };
    // Read under the course lock, which a folder rebuild takes to re-anchor
    // the course's lessons: content written from sources the lesson no
    // longer has is not published.
    if (lesson.groundingKey !== undefined) {
      const current = await currentGroundingKey(tx, { ownerId: job.ownerId, courseId: job.courseId, lessonId: job.lessonId });
      if (current !== lesson.groundingKey) return { ok: false, reason: "grounding_changed" };
    }

    const now = new Date();
    await tx
      .update(lessonsTable)
      .set({
        title: lesson.title,
        status: "generated",
        blocks: lesson.blocks,
        estimatedMinutes: lesson.estimatedMinutes,
        version: sql`${lessonsTable.version} + 1`,
        updatedAt: now,
      })
      .where(eq(lessonsTable.id, job.lessonId));

    const sumResult = await tx
      .select({
        total: sql<number>`coalesce(sum(${lessonsTable.estimatedMinutes}), 0)`,
      })
      .from(lessonsTable)
      .where(
        and(
          eq(lessonsTable.courseId, job.courseId),
          eq(lessonsTable.status, "generated"),
        )
      );
    const totalMinutes = Number(sumResult[0]?.total || 0);

    await tx
      .update(coursesTable)
      .set({
        estimatedMinutes: totalMinutes,
        updatedAt: now,
      })
      .where(eq(coursesTable.id, job.courseId));

    await tx
      .update(lessonGenerationJobs)
      .set({
        status: "completed",
        stage: "completed",
        progressCompleted: sql`${lessonGenerationJobs.progressTotal}`,
        lastError: null,
        errorCategory: null,
        leaseOwner: null,
        leaseToken: null,
        leaseExpiresAt: null,
        completedAt: now,
        updatedAt: now,
      })
      .where(eq(lessonGenerationJobs.id, job.id));

    return { ok: true };
  });
}

/** Best-effort progressive publish: write an in-order PREFIX of ready blocks into
 * the still-"generating" lesson so the reader can render early content while later
 * batches finish. Never authoritative — the final publishLessonAndCompleteJob
 * overwrites with the validated full set. Fenced like every worker mutation, and
 * gated on status="generating" so it can never clobber a lesson the final publish
 * already flipped to "generated". Leaves status/version/course minutes untouched.
 * Returns {ok:false} on a lost lease or a raced status flip so the caller can skip. */
export async function publishPartialLessonBlocks(
  fence: Fence,
  input: { blocks: CourseBlock[]; groundingKey?: string },
): Promise<{ ok: boolean; reason?: "grounding_changed" }> {
  requireDatabase();
  // The prefix is composed of already-checkpointed, compiler-validated blocks with
  // no pending image blocks — same safety net the authoritative publish uses.
  await assertPersistableCourseBlocks(input.blocks);
  return getDb().transaction(async (tx) => {
    const job = await lockCourseThenFencedJob(tx, fence);
    if (!job) return { ok: false };
    // As the final publication: a prefix written from sources the lesson no
    // longer has is not shown.
    if (input.groundingKey !== undefined) {
      const current = await currentGroundingKey(tx, { ownerId: job.ownerId, courseId: job.courseId, lessonId: job.lessonId });
      if (current !== input.groundingKey) return { ok: false, reason: "grounding_changed" };
    }

    const updated = await tx
      .update(lessonsTable)
      .set({ blocks: input.blocks, version: sql`${lessonsTable.version} + 1`, updatedAt: new Date() })
      .where(and(eq(lessonsTable.id, job.lessonId), eq(lessonsTable.status, "generating")))
      .returning({ id: lessonsTable.id });
    return { ok: updated.length > 0 };
  });
}

// ── Owner-scoped reads ───────────────────────────────────────────────────────

export async function getLessonGenerationJob(jobId: string, ownerId?: string | null): Promise<LessonGenerationJobSummary | undefined> {
  if (!ownerId || !hasDatabaseUrl()) return undefined;
  const rows = await getDb()
    .select()
    .from(lessonGenerationJobs)
    .where(and(eq(lessonGenerationJobs.id, jobId), eq(lessonGenerationJobs.ownerId, ownerId)))
    .limit(1);
  return rows[0] ? rowToSummary(rows[0]) : undefined;
}

export async function getLessonGenerationJobByLessonId(
  lessonId: string,
  ownerId?: string | null,
): Promise<LessonGenerationJobSummary | undefined> {
  if (!ownerId || !hasDatabaseUrl()) return undefined;
  const rows = await getDb()
    .select()
    .from(lessonGenerationJobs)
    .where(and(eq(lessonGenerationJobs.lessonId, lessonId), eq(lessonGenerationJobs.ownerId, ownerId)))
    .limit(1);
  return rows[0] ? rowToSummary(rows[0]) : undefined;
}

export async function listLessonGenerationJobsByCourse(
  courseId: string,
  ownerId?: string | null,
): Promise<LessonGenerationJobSummary[]> {
  if (!ownerId || !hasDatabaseUrl()) return [];
  const rows = await getDb()
    .select()
    .from(lessonGenerationJobs)
    .where(and(eq(lessonGenerationJobs.courseId, courseId), eq(lessonGenerationJobs.ownerId, ownerId)));
  return rows.map(rowToSummary);
}

/** Owner-scoped lesson jobs that still need attention (queued/running/failed) —
 * used by the Library to surface first/lazy lesson generation. Completed jobs are
 * omitted because the generated lesson is already visible on the course. */
export async function listActiveLessonGenerationJobsByOwner(ownerId?: string | null): Promise<LessonGenerationJobSummary[]> {
  if (!ownerId || !hasDatabaseUrl()) return [];
  const rows = await getDb()
    .select()
    .from(lessonGenerationJobs)
    .where(and(eq(lessonGenerationJobs.ownerId, ownerId), sql`${lessonGenerationJobs.status} <> 'completed'`));
  return rows.map(rowToSummary);
}

/** Full job row (worker-internal). */
export async function loadLessonGenerationJob(jobId: string): Promise<LessonGenerationJob | undefined> {
  requireDatabase();
  const rows = await getDb().select().from(lessonGenerationJobs).where(eq(lessonGenerationJobs.id, jobId)).limit(1);
  return rows[0] ? rowToJob(rows[0]) : undefined;
}

// ── Row mappers ──────────────────────────────────────────────────────────────

function rowToJob(row: typeof lessonGenerationJobs.$inferSelect): LessonGenerationJob {
  return {
    id: row.id,
    ownerId: row.ownerId,
    courseId: row.courseId,
    lessonId: row.lessonId,
    status: row.status as LessonGenerationJobStatus,
    stage: row.stage as LessonGenerationStage,
    attempts: row.attempts,
    maxAttempts: row.maxAttempts,
    sliceCount: row.sliceCount,
    progressCompleted: row.progressCompleted,
    progressTotal: row.progressTotal,
    leaseOwner: row.leaseOwner,
    leaseToken: row.leaseToken,
    leaseExpiresAt: row.leaseExpiresAt?.getTime() ?? null,
    heartbeatAt: row.heartbeatAt?.getTime() ?? null,
    lastError: row.lastError,
    errorCategory: row.errorCategory,
    startedAt: row.startedAt?.getTime() ?? null,
    completedAt: row.completedAt?.getTime() ?? null,
    createdAt: row.createdAt.getTime(),
    updatedAt: row.updatedAt.getTime(),
  };
}

function rowToSummary(row: typeof lessonGenerationJobs.$inferSelect): LessonGenerationJobSummary {
  return {
    id: row.id,
    courseId: row.courseId,
    lessonId: row.lessonId,
    status: row.status as LessonGenerationJobStatus,
    stage: row.stage as LessonGenerationStage,
    attempts: row.attempts,
    maxAttempts: row.maxAttempts,
    progressCompleted: row.progressCompleted,
    progressTotal: row.progressTotal,
    lastError: row.lastError,
    createdAt: row.createdAt.getTime(),
    updatedAt: row.updatedAt.getTime(),
  };
}

export function toLessonGenerationJobSummary(job: LessonGenerationJob): LessonGenerationJobSummary {
  return {
    id: job.id,
    courseId: job.courseId,
    lessonId: job.lessonId,
    status: job.status,
    stage: job.stage,
    attempts: job.attempts,
    maxAttempts: job.maxAttempts,
    progressCompleted: job.progressCompleted,
    progressTotal: job.progressTotal,
    lastError: job.lastError,
    createdAt: job.createdAt,
    updatedAt: job.updatedAt,
  };
}

function rawRowToJob(row: Record<string, unknown>): LessonGenerationJob {
  return {
    id: String(row.id),
    ownerId: String(row.owner_id),
    courseId: String(row.course_id),
    lessonId: String(row.lesson_id),
    status: String(row.status) as LessonGenerationJobStatus,
    stage: String(row.stage) as LessonGenerationStage,
    attempts: Number(row.attempts ?? 0),
    maxAttempts: Number(row.max_attempts ?? MAX_WORKER_ATTEMPTS),
    sliceCount: Number(row.slice_count ?? 0),
    progressCompleted: Number(row.progress_completed ?? 0),
    progressTotal: Number(row.progress_total ?? 0),
    leaseOwner: typeof row.lease_owner === "string" ? row.lease_owner : null,
    leaseToken: typeof row.lease_token === "string" ? row.lease_token : null,
    leaseExpiresAt: timestampToMs(row.lease_expires_at),
    heartbeatAt: timestampToMs(row.heartbeat_at),
    lastError: typeof row.last_error === "string" ? row.last_error : null,
    errorCategory: typeof row.error_category === "string" ? row.error_category : null,
    startedAt: timestampToMs(row.started_at),
    completedAt: timestampToMs(row.completed_at),
    createdAt: timestampToMs(row.created_at) ?? Date.now(),
    updatedAt: timestampToMs(row.updated_at) ?? Date.now(),
  };
}

function timestampToMs(value: unknown): number | null {
  if (!value) return null;
  if (value instanceof Date) return value.getTime();
  const parsed = new Date(String(value)).getTime();
  return Number.isFinite(parsed) ? parsed : null;
}

function rowsFromResult(result: unknown): Array<Record<string, unknown>> {
  if (Array.isArray(result)) return result as Array<Record<string, unknown>>;
  const rows = (result as { rows?: unknown })?.rows;
  return Array.isArray(rows) ? (rows as Array<Record<string, unknown>>) : [];
}
