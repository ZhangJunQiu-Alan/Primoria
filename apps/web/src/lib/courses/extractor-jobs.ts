import { randomBytes } from "node:crypto";
import { and, eq, sql } from "drizzle-orm";
import { getDb, hasDatabaseUrl, type DbOrTx } from "../db/client";
import { scheduleJobRun } from "../jobs/dispatch";
import { extractorJobs } from "../db/schema";
import type { GenerationErrorCategory } from "../ai/course-generation/generation-errors";

// Recoverable post-lesson Extractor job store. One row per lesson (unique
// lesson_id), reused on re-run. Mirrors the lease/fencing model of
// learning-progress-jobs.ts, but simpler: a single LLM distillation step, no
// stage and no decision gate (extracted facts auto-apply). Every worker mutation
// is fenced by the active (status=running, lease_owner, lease_token,
// unexpired-lease) tuple, and lease comparisons use database time.

export type ExtractorJobStatus = "queued" | "running" | "completed" | "failed";

export type ExtractorJob = {
  id: string;
  ownerId: string;
  courseId: string;
  lessonId: string;
  graphId: string | null;
  status: ExtractorJobStatus;
  attempts: number;
  maxAttempts: number;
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

export type ExtractorClaim = {
  job: ExtractorJob;
  workerId: string;
  leaseToken: string;
  leaseExpiresAt: number;
};

export type EnqueueExtractorJobInput = {
  ownerId: string;
  courseId: string;
  lessonId: string;
  graphId?: string | null;
};

export type EnqueueExtractorJobResult =
  | { kind: "queued" | "running" | "retried"; job: ExtractorJob }
  | { kind: "completed"; job: ExtractorJob };

export const LEASE_DURATION_MS = 2 * 60_000;
export const HEARTBEAT_INTERVAL_MS = 30_000;
export const MAX_WORKER_ATTEMPTS = 2;
const LEASE_SECONDS = LEASE_DURATION_MS / 1_000;

// From the moment of the write, not the transaction's start.
const leaseExpiryExpr = sql.raw(`clock_timestamp() + interval '${LEASE_SECONDS} seconds'`);

function randomId(prefix: string) {
  return `${prefix}_${randomBytes(9).toString("base64url")}${Date.now().toString(36)}`;
}

function newLeaseToken() {
  return randomBytes(24).toString("base64url");
}

function requireDatabase() {
  if (!hasDatabaseUrl()) throw new Error("DATABASE_URL is not configured. Extractor jobs require Postgres.");
}

// ── Enqueue ──────────────────────────────────────────────────────────────────

/** Idempotently enqueue (or re-run) one extraction job per lesson. */
export async function enqueueExtractorJob(input: EnqueueExtractorJobInput, db?: DbOrTx): Promise<EnqueueExtractorJobResult> {
  requireDatabase();
  const { ownerId, courseId, lessonId, graphId } = input;
  if (!ownerId || !courseId || !lessonId) throw new Error("ownerId, courseId and lessonId are required to enqueue an extractor job.");

  const run = async (tx: DbOrTx): Promise<EnqueueExtractorJobResult> => {
    const existingRows = await tx.select().from(extractorJobs).where(eq(extractorJobs.lessonId, lessonId)).for("update");
    const existing = existingRows[0] ? rowToJob(existingRows[0]) : null;
    const now = new Date();

    if (existing && (existing.status === "queued" || existing.status === "running")) {
      return { kind: existing.status, job: existing };
    }
    // Already extracted — do not re-run automatically (the worker is idempotent,
    // but a completed lesson's window does not change).
    if (existing && existing.status === "completed") {
      return { kind: "completed", job: existing };
    }
    if (existing && existing.status === "failed") {
      const rows = await tx
        .update(extractorJobs)
        .set({
          status: "queued",
          attempts: 0,
          leaseOwner: null,
          leaseToken: null,
          leaseExpiresAt: null,
          heartbeatAt: null,
          lastError: null,
          errorCategory: null,
          completedAt: null,
          updatedAt: now,
        })
        .where(eq(extractorJobs.id, existing.id))
        .returning();
      return { kind: "retried", job: rowToJob(rows[0]) };
    }

    const rows = await tx
      .insert(extractorJobs)
      .values({
        id: randomId("exjob"),
        ownerId,
        courseId,
        lessonId,
        graphId: graphId ?? null,
        status: "queued",
        attempts: 0,
        maxAttempts: MAX_WORKER_ATTEMPTS,
        createdAt: now,
        updatedAt: now,
      })
      .returning();
    return { kind: "queued", job: rowToJob(rows[0]) };
  };

  const result = await (db ? run(db) : getDb().transaction(run));
  // Start the executor once this request has responded (the enqueue has committed).
  if (result.kind === "queued" || result.kind === "retried") scheduleJobRun("extractor", "enqueue");
  return result;
}

export async function reconcileMissingExtractorJobs(limit = 100): Promise<number> {
  requireDatabase();
  const batchSize = Math.max(1, Math.min(Math.floor(limit), 1_000));
  const result = await getDb().execute(sql`
    insert into extractor_jobs (
      id, owner_id, course_id, lesson_id, graph_id, status,
      attempts, max_attempts, created_at, updated_at
    )
    select
      'exjob_reconcile_' || md5(event.lesson_id),
      event.owner_id,
      event.course_id,
      event.lesson_id,
      event.graph_id,
      'queued', 0, ${MAX_WORKER_ATTEMPTS}, now(), now()
    from learning_events as event
    inner join courses as course
      on course.id = event.course_id and course.owner_id = event.owner_id
    inner join lessons as lesson
      on lesson.id = event.lesson_id
      and lesson.course_id = course.id and lesson.owner_id = event.owner_id
    where event.type = 'lesson.completed'
      and event.course_id is not null
      and event.lesson_id is not null
      and not exists (
        select 1 from extractor_jobs as job where job.lesson_id = event.lesson_id
      )
    order by event.created_at asc
    limit ${batchSize}
    on conflict (lesson_id) do nothing
    returning id
  `);
  if (Array.isArray(result)) return result.length;
  return Array.isArray((result as { rows?: unknown[] }).rows) ? (result as { rows: unknown[] }).rows.length : 0;
}

// ── Claim & lease ──────────────────────────────────────────────────────────────

export async function failExhaustedExtractorJobs(): Promise<void> {
  requireDatabase();
  // Fail any expired jobs that have exhausted their retry budget.
  await getDb().execute(sql`
    update extractor_jobs
    set
      status = 'failed',
      last_error = 'Lease expired and attempts exhausted.',
      error_category = 'lease_lost',
      lease_owner = null,
      lease_token = null,
      lease_expires_at = null,
      completed_at = now(),
      updated_at = now()
    where status = 'running'
      and lease_expires_at is not null
      and lease_expires_at < now()
      and attempts >= max_attempts
  `);
}

/** Atomically claim one eligible job with FOR UPDATE SKIP LOCKED. Eligible:
 * queued, or running with an expired lease and remaining attempts. */
export async function claimNextExtractorJob(
  { workerId, expireExhausted = true }: { workerId: string; expireExhausted?: boolean },
): Promise<ExtractorClaim | undefined> {
  requireDatabase();
  if (expireExhausted) await failExhaustedExtractorJobs();

  const leaseToken = newLeaseToken();
  const result = await getDb().execute(sql`
    with candidate as (
      select id
      from extractor_jobs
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
    update extractor_jobs as job
    set
      status = 'running',
      attempts = job.attempts + 1,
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

/** Renew the lease: checked once the row is locked and extended from that
 * moment (see lockFencedRow). */
export async function renewExtractorLease(jobId: string, workerId: string, leaseToken: string): Promise<boolean> {
  requireDatabase();
  return getDb().transaction(async (tx) => {
    if (!(await lockFencedRow(tx, { jobId, workerId, leaseToken }))) return false;
    await tx
      .update(extractorJobs)
      .set({ leaseExpiresAt: leaseExpiryExpr, heartbeatAt: sql`clock_timestamp()`, updatedAt: sql`clock_timestamp()` })
      .where(eq(extractorJobs.id, jobId));
    return true;
  });
}

// ── Fenced worker mutations ────────────────────────────────────────────────────

export type Fence = { jobId: string; workerId: string; leaseToken: string };

function fencedWhere({ jobId, workerId, leaseToken }: Fence) {
  return and(
    eq(extractorJobs.id, jobId),
    eq(extractorJobs.status, "running"),
    eq(extractorJobs.leaseOwner, workerId),
    eq(extractorJobs.leaseToken, leaseToken),
    sql`${extractorJobs.leaseExpiresAt} > now()`,
  );
}

/** This job's row, locked inside `tx`, with its lease checked against the
 * clock once the lock is held: waiting for the lock may outlast the lease, and
 * a condition in the locking query is decided before that wait (a row another
 * transaction only locked, as an enqueue does, is not re-checked). */
async function lockFencedRow(tx: DbOrTx, fence: Fence) {
  const [job] = await tx.select().from(extractorJobs).where(fencedWhere(fence)).for("update");
  if (!job) return undefined;
  const live = rowsFromResult(
    await tx.execute(sql`select lease_expires_at > clock_timestamp() as live from extractor_jobs where id = ${job.id}`),
  );
  return live[0]?.live === true ? job : undefined;
}

export type FailExtractorJobResult = { ok: false } | { ok: true; status: "queued" | "failed" };

/** Fenced failure transition. Retryable failures with budget left requeue;
 * otherwise the job fails permanently. */
export async function failExtractorJob(
  fence: Fence,
  failure: { error: string; category: GenerationErrorCategory; retryable: boolean },
): Promise<FailExtractorJobResult> {
  requireDatabase();
  return getDb().transaction(async (tx) => {
    const job = await lockFencedRow(tx, fence);
    if (!job) return { ok: false };

    const now = new Date();
    const lastError = failure.error.slice(0, 1_000);
    const willRetry = failure.retryable && job.attempts < job.maxAttempts;

    if (willRetry) {
      await tx
        .update(extractorJobs)
        .set({ status: "queued", lastError, errorCategory: failure.category, leaseOwner: null, leaseToken: null, leaseExpiresAt: null, updatedAt: now })
        .where(eq(extractorJobs.id, job.id));
      return { ok: true, status: "queued" };
    }

    await tx
      .update(extractorJobs)
      .set({ status: "failed", lastError, errorCategory: failure.category, leaseOwner: null, leaseToken: null, leaseExpiresAt: null, completedAt: now, updatedAt: now })
      .where(eq(extractorJobs.id, job.id));
    return { ok: true, status: "failed" };
  });
}

/** Fenced completion inside the caller's transaction. Returns true only when
 * this worker still owns the lease (see lockFencedRow) — so a caller can write
 * the distilled facts in the SAME transaction and have the whole thing roll
 * back if the lease was lost. */
export async function completeExtractorJobTx(tx: DbOrTx, fence: Fence): Promise<boolean> {
  if (!(await lockFencedRow(tx, fence))) return false;
  const now = new Date();
  await tx
    .update(extractorJobs)
    .set({
      status: "completed",
      leaseOwner: null,
      leaseToken: null,
      leaseExpiresAt: null,
      completedAt: now,
      updatedAt: now,
    })
    .where(eq(extractorJobs.id, fence.jobId));
  return true;
}

/** Fenced completion (no facts). Used when there is nothing to distill. */
export async function completeExtractorJob(fence: Fence): Promise<{ ok: boolean }> {
  requireDatabase();
  return { ok: await getDb().transaction((tx) => completeExtractorJobTx(tx, fence)) };
}

// ── Row mappers ────────────────────────────────────────────────────────────────

function rowToJob(row: typeof extractorJobs.$inferSelect): ExtractorJob {
  return {
    id: row.id,
    ownerId: row.ownerId,
    courseId: row.courseId,
    lessonId: row.lessonId,
    graphId: row.graphId,
    status: row.status as ExtractorJobStatus,
    attempts: row.attempts,
    maxAttempts: row.maxAttempts,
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

function rawRowToJob(row: Record<string, unknown>): ExtractorJob {
  return {
    id: String(row.id),
    ownerId: String(row.owner_id),
    courseId: String(row.course_id),
    lessonId: String(row.lesson_id),
    graphId: typeof row.graph_id === "string" ? row.graph_id : null,
    status: String(row.status) as ExtractorJobStatus,
    attempts: Number(row.attempts ?? 0),
    maxAttempts: Number(row.max_attempts ?? MAX_WORKER_ATTEMPTS),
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
