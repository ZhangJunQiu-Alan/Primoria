import { randomBytes } from "node:crypto";
import { and, eq, sql } from "drizzle-orm";

import type { GenerationErrorCategory } from "../ai/course-generation/generation-errors";
import { getDb, type DbOrTx } from "../db/client";
import { withClaimLock } from "../jobs/claim-lock";
import { scheduleJobRun } from "../jobs/dispatch";
import { learningMaterials, materialKgJobs, type MaterialKgJobRow } from "../db/schema";

// Recoverable per-lecture KG jobs (docs/product/subject-folders.md §4.1).
// Lease/fencing mirrors profile_fact_intake_jobs. The claim skips any folder
// that already has a live running job, so a lecture's concept merging always
// reads the folder graph the previous lecture produced.
//
// Lock order, everywhere: the folder's KG lock (claim, publication, and
// every other transaction that rebuilds a folder graph), then the material
// row, then its job row. Deleting or moving a material
// locks the material first and then reaches the job (cascade, upsert), so no
// path holds a job while it waits for its material.

export const LECTURE_KG_LEASE_DURATION_MS = 2 * 60_000;
export const LECTURE_KG_HEARTBEAT_INTERVAL_MS = 30_000;
export const LECTURE_KG_MAX_ATTEMPTS = 2;
const LEASE_SECONDS = LECTURE_KG_LEASE_DURATION_MS / 1_000;

export type LectureKgClaim = { job: MaterialKgJobRow; workerId: string; leaseToken: string };
export type LectureKgFence = { jobId: string; workerId: string; leaseToken: string };

function randomJobId() {
  return `mkgj_${randomBytes(9).toString("base64url")}${Date.now().toString(36)}`;
}

// The lease must still be live: once it lapses another lecture of the folder
// may be claimed, and the lapsed one must not renew, publish or fail over it.
function fencedWhere(fence: LectureKgFence) {
  return and(
    eq(materialKgJobs.id, fence.jobId),
    eq(materialKgJobs.leaseOwner, fence.workerId),
    eq(materialKgJobs.leaseToken, fence.leaseToken),
    eq(materialKgJobs.status, "running"),
    sql`${materialKgJobs.leaseExpiresAt} > now()`,
  );
}

/** Queue (or re-queue) a lecture's KG build and mark the file pending. */
export async function enqueueLectureKgJob(db: DbOrTx, input: { ownerId: string; materialId: string; folderId: string }): Promise<void> {
  const now = new Date();
  await db
    .insert(materialKgJobs)
    .values({ id: randomJobId(), ownerId: input.ownerId, materialId: input.materialId, folderId: input.folderId, maxAttempts: LECTURE_KG_MAX_ATTEMPTS, createdAt: now, updatedAt: now })
    .onConflictDoUpdate({
      target: materialKgJobs.materialId,
      set: {
        folderId: input.folderId,
        status: "queued",
        attempts: 0,
        leaseOwner: null,
        leaseToken: null,
        leaseExpiresAt: null,
        heartbeatAt: null,
        lastError: null,
        errorCategory: null,
        startedAt: null,
        completedAt: null,
        createdAt: now,
        updatedAt: now,
      },
    });
  await setMaterialKgStatus(db, input.ownerId, input.materialId, "pending");
  // Runs after the response, so the caller's transaction has committed.
  scheduleJobRun("lectureKg", "enqueue");
}

export async function setMaterialKgStatus(
  db: DbOrTx,
  ownerId: string,
  materialId: string,
  status: "pending" | "processing" | "ready" | "failed" | "skipped",
): Promise<void> {
  await db
    .update(learningMaterials)
    .set({ kgStatus: status, updatedAt: new Date() })
    .where(and(eq(learningMaterials.ownerId, ownerId), eq(learningMaterials.id, materialId)));
}

function folderKgLockKey(folderId: string) {
  return `primoria:lecture-kg-folder:${folderId}`;
}

/** Take the KG locks of these folders (sorted, so two movers never wait on
 * each other in opposite order). Every transaction that rebuilds a folder's
 * graph takes them first, before any material row: a rebuild then always
 * assembles from committed lectures, never beside another rebuild or a
 * lecture's publication. */
export async function lockFolderGraphs(tx: DbOrTx, folderIds: readonly (string | null | undefined)[]): Promise<void> {
  const ids = [...new Set(folderIds.filter((id): id is string => Boolean(id)))].sort();
  for (const id of ids) await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended(${folderKgLockKey(id)}, 0))`);
}

/** A material changed folder between reading it and locking it: run the
 * transaction again with the right folder locks. */
export class MaterialMovedError extends Error {}

/** Run `work` again (up to three times) when a concurrent move made it lock
 * the wrong folder. */
export async function retryOnMaterialMoved<T>(work: () => Promise<T>): Promise<T> {
  for (let attempt = 1; ; attempt += 1) {
    try {
      return await work();
    } catch (error) {
      if (!(error instanceof MaterialMovedError) || attempt >= 3) throw error;
    }
  }
}

const CLAIMABLE = sql`(job.status = 'queued' or (job.status = 'running' and job.lease_expires_at < now() and job.attempts < job.max_attempts))`;
const NO_LIVE_FOLDER_RUN = sql`not exists (
  select 1 from material_kg_jobs other
  where other.folder_id = job.folder_id
    and other.id <> job.id
    and other.status = 'running'
    and other.lease_expires_at >= now()
)`;

export async function claimNextLectureKgJob({ workerId }: { workerId: string }): Promise<LectureKgClaim | undefined> {
  const leaseToken = randomBytes(24).toString("base64url");
  // Under the claim lock: the one-running-lecture-per-folder rule below must
  // see every claim made before this one. Nothing here waits on a row: a
  // folder whose lecture is being published, or a material or job someone
  // else holds, is skipped this time.
  const id = await withClaimLock("lectureKg", async (tx) => {
    const candidates = (await tx.execute(sql`
      select job.id, job.material_id as "materialId", job.folder_id as "folderId"
      from material_kg_jobs job
      where ${CLAIMABLE} and ${NO_LIVE_FOLDER_RUN}
      order by job.created_at asc
      limit 20
    `)) as unknown as { id: string; materialId: string; folderId: string }[];
    for (const candidate of candidates) {
      const [folder] = (await tx.execute(sql`
        select pg_try_advisory_xact_lock(hashtextextended(${folderKgLockKey(candidate.folderId)}, 0)) as free
      `)) as unknown as { free: boolean }[];
      if (!folder?.free) continue;
      const material = (await tx.execute(sql`
        select id from learning_materials where id = ${candidate.materialId} for update skip locked
      `)) as unknown as { id: string }[];
      if (!material[0]) continue;
      const rows = (await tx.execute(sql`
        with locked as (
          select job.id from material_kg_jobs job
          where job.id = ${candidate.id} and ${CLAIMABLE} and ${NO_LIVE_FOLDER_RUN}
          for update skip locked
        )
        update material_kg_jobs as job
        set status = 'running',
            attempts = job.attempts + 1,
            lease_owner = ${workerId},
            lease_token = ${leaseToken},
            lease_expires_at = now() + interval '${sql.raw(String(LEASE_SECONDS))} seconds',
            heartbeat_at = now(),
            started_at = coalesce(job.started_at, now()),
            updated_at = now()
        from locked
        where job.id = locked.id
        returning job.id, job.owner_id as "ownerId", job.material_id as "materialId"
      `)) as unknown as { id: string; ownerId: string; materialId: string }[];
      if (!rows[0]) continue;
      // In the claim's transaction: the file shows processing only while this
      // lease holds it.
      await setMaterialKgStatus(tx, rows[0].ownerId, rows[0].materialId, "processing");
      return rows[0].id;
    }
    return undefined;
  });
  if (!id) return undefined;
  const [job] = await getDb().select().from(materialKgJobs).where(eq(materialKgJobs.id, id)).limit(1);
  if (!job) return undefined;
  return { job, workerId, leaseToken };
}

/** Start of a transaction that publishes (or skips) a claimed lecture: takes
 * the folder's KG lock, then the material, then the job, and checks the lease
 * against the clock now (not the transaction's start). While it holds the
 * folder lock no other lecture of the folder can be claimed, so nothing is
 * computed against a graph this publication is about to change. False when
 * the lease is gone (or the material with it). */
export async function lockLectureKgPublication(
  tx: DbOrTx,
  fence: LectureKgFence,
  target: { materialId: string; folderId: string },
): Promise<boolean> {
  await lockFolderGraphs(tx, [target.folderId]);
  const material = (await tx.execute(sql`
    select id from learning_materials where id = ${target.materialId} for update
  `)) as unknown as { id: string }[];
  if (!material[0]) return false;
  const job = (await tx.execute(sql`
    select id from material_kg_jobs
    where id = ${fence.jobId} and material_id = ${target.materialId}
      and lease_owner = ${fence.workerId} and lease_token = ${fence.leaseToken}
      and status = 'running'
    for update
  `)) as unknown as { id: string }[];
  return Boolean(job[0]) && (await leaseStillLive(tx, fence.jobId));
}

/** The locked job's lease against the clock, checked once the row lock is
 * held: waiting for a lock may outlast the lease, and a condition in the
 * locking query itself can be decided before that wait. */
async function leaseStillLive(tx: DbOrTx, jobId: string): Promise<boolean> {
  const rows = (await tx.execute(sql`
    select lease_expires_at > clock_timestamp() as live from material_kg_jobs where id = ${jobId}
  `)) as unknown as { live: boolean }[];
  return rows[0]?.live === true;
}

/** Extend a live lease from the current moment: the job row is locked first
 * and its lease checked against the clock after any wait for that lock. */
export async function renewLectureKgLease(fence: LectureKgFence): Promise<boolean> {
  return getDb().transaction(async (tx) => {
    const [row] = await tx.select({ id: materialKgJobs.id }).from(materialKgJobs).where(fencedWhere(fence)).for("update");
    if (!row || !(await leaseStillLive(tx, row.id))) return false;
    await tx
      .update(materialKgJobs)
      .set({
        leaseExpiresAt: sql`clock_timestamp() + interval '${sql.raw(String(LEASE_SECONDS))} seconds'`,
        heartbeatAt: sql`clock_timestamp()`,
        updatedAt: sql`clock_timestamp()`,
      })
      .where(eq(materialKgJobs.id, row.id));
    return true;
  });
}

/** Fenced completion inside the caller's transaction (with the subgraph write
 * and the folder rebuild), so a worker that lost its lease publishes nothing. */
export async function completeLectureKgJobTx(db: DbOrTx, fence: LectureKgFence): Promise<boolean> {
  const now = new Date();
  const rows = await db
    .update(materialKgJobs)
    .set({ status: "completed", leaseOwner: null, leaseToken: null, leaseExpiresAt: null, completedAt: now, updatedAt: now })
    .where(fencedWhere(fence))
    .returning({ id: materialKgJobs.id });
  return rows.length > 0;
}

export async function failLectureKgJob(
  fence: LectureKgFence,
  failure: { category: GenerationErrorCategory; retryable: boolean },
): Promise<{ ok: false } | { ok: true; status: "queued" | "failed" }> {
  return getDb().transaction(async (tx) => {
    // Material before job (see the lock order above).
    const [target] = await tx.select({ materialId: materialKgJobs.materialId }).from(materialKgJobs).where(eq(materialKgJobs.id, fence.jobId));
    if (!target) return { ok: false } as const;
    await tx.select({ id: learningMaterials.id }).from(learningMaterials).where(eq(learningMaterials.id, target.materialId)).for("update");
    // The lease against the clock once the job is locked: waiting may have
    // outlasted it, and then stale recovery decides, not this worker.
    const [row] = await tx.select().from(materialKgJobs).where(fencedWhere(fence)).for("update");
    if (!row || !(await leaseStillLive(tx, row.id))) return { ok: false } as const;
    const now = new Date();
    const willRetry = failure.retryable && row.attempts < row.maxAttempts;
    await tx
      .update(materialKgJobs)
      .set({
        status: willRetry ? "queued" : "failed",
        lastError: `Lecture knowledge graph failed (${failure.category}).`,
        errorCategory: failure.category,
        leaseOwner: null,
        leaseToken: null,
        leaseExpiresAt: null,
        ...(willRetry ? {} : { completedAt: now }),
        updatedAt: now,
      })
      .where(eq(materialKgJobs.id, row.id));
    await setMaterialKgStatus(tx, row.ownerId, row.materialId, willRetry ? "pending" : "failed");
    return { ok: true, status: willRetry ? "queued" : "failed" } as const;
  });
}

/** Expired leases with no attempts left become failed (a crashed worker).
 * Each in its own short transaction, material before job; a row someone
 * else holds is left for the next sweep. */
export async function failExhaustedLectureKgJobs(limit = 100): Promise<number> {
  const candidates = (await getDb().execute(sql`
    select id, material_id as "materialId" from material_kg_jobs
    where status = 'running' and lease_expires_at < now() and attempts >= max_attempts
    order by updated_at asc
    limit ${limit}
  `)) as unknown as { id: string; materialId: string }[];
  let failed = 0;
  for (const candidate of candidates) {
    const done = await getDb().transaction(async (tx) => {
      const material = (await tx.execute(sql`
        select id from learning_materials where id = ${candidate.materialId} for update skip locked
      `)) as unknown as { id: string }[];
      if (!material[0]) return false;
      const rows = (await tx.execute(sql`
        with exhausted as (
          select id from material_kg_jobs
          where id = ${candidate.id} and status = 'running' and lease_expires_at < now() and attempts >= max_attempts
          for update skip locked
        )
        update material_kg_jobs as job
        set status = 'failed',
            last_error = 'Lecture knowledge graph exhausted its retry attempts after lease expiry.',
            error_category = 'provider',
            lease_owner = null,
            lease_token = null,
            lease_expires_at = null,
            completed_at = now(),
            updated_at = now()
        from exhausted
        where job.id = exhausted.id
        returning job.owner_id, job.material_id
      `)) as unknown as { owner_id: string; material_id: string }[];
      for (const row of rows) await setMaterialKgStatus(tx, row.owner_id, row.material_id, "failed");
      return rows.length > 0;
    });
    if (done) failed += 1;
  }
  return failed;
}
