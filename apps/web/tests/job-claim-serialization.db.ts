#!/usr/bin/env tsx
// Claims that must not run two jobs of one scope at once, raced on purpose:
// one running lecture per material folder, one running progress job per
// learner. Each claim takes a queue-wide advisory lock, so the NOT EXISTS rule
// sees every claim committed before it.
import {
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

import { sql as sqlTag } from "drizzle-orm";

const NAME = "job-claim-serialization.db";
const RACERS = 6;

async function main() {
  if (skipWithoutTestDb(NAME)) return;
  const sql = await setupTestDb();
  const lectureKg = await import("../src/lib/materials/lecture-kg-jobs");
  const progress = await import("../src/lib/courses/learning-progress-jobs");
  const executor = await import("../src/lib/jobs/executor");
  const { getDb } = await import("../src/lib/db/client");

  try {
    await resetTestDb(sql);

    // ── lecture KG: one running lecture per folder ───────────────────────────
    {
      const ownerId = "kg_owner";
      await seedUser(sql, ownerId);
      const folders = ["fold_a", "fold_b"];
      for (const folderId of folders) {
        await sql`insert into material_folders (id, owner_id, name, kind, created_at, updated_at)
                  values (${folderId}, ${ownerId}, ${folderId}, 'subject', now(), now())`;
      }
      let seq = 0;
      for (const folderId of folders) {
        for (let i = 0; i < 3; i += 1) {
          seq += 1;
          const materialId = `mat_${seq}`;
          await sql`insert into learning_materials (id, owner_id, title, file_name, mime_type, byte_length, content_sha256, char_count, chunk_count, folder_id)
                    values (${materialId}, ${ownerId}, ${materialId}, ${`${materialId}.md`}, 'text/markdown', 10, ${`sha_${seq}`}, 10, 1, ${folderId})`;
          await lectureKg.enqueueLectureKgJob(getDb(), { ownerId, materialId, folderId });
        }
      }
      ok((await executor.hasRunnableJobs()) === true, "queued lectures make the executor runnable");

      const claims = await Promise.all(
        Array.from({ length: RACERS }, (_, index) => lectureKg.claimNextLectureKgJob({ workerId: `kg_w${index}` })),
      );
      const won = claims.filter((claim) => claim !== undefined);
      const perFolder = new Map<string, number>();
      for (const claim of won) perFolder.set(claim.job.folderId, (perFolder.get(claim.job.folderId) ?? 0) + 1);
      ok(won.length === folders.length, `racing claims start one lecture per folder (got ${won.length})`);
      ok([...perFolder.values()].every((count) => count === 1), "no folder has two running lectures");

      const [running] = await sql`select count(*)::int as n from material_kg_jobs where status = 'running'`;
      ok(running.n === folders.length, "the database agrees: one running lecture per folder");

      // Once a folder's lecture is no longer running, its next one is claimable.
      const first = won[0]!;
      await sql`update material_kg_jobs set status = 'completed', lease_owner = null, lease_token = null, lease_expires_at = null where id = ${first.job.id}`;
      const next = await lectureKg.claimNextLectureKgJob({ workerId: "kg_next" });
      ok(next?.job.folderId === first.job.folderId, "the folder's next lecture is claimed after the first finishes");

      // An expired lease no longer blocks its folder.
      const other = won[1]!;
      await sql`update material_kg_jobs set lease_expires_at = now() - interval '1 second' where id = ${other.job.id}`;
      const reclaimed = await lectureKg.claimNextLectureKgJob({ workerId: "kg_reclaim" });
      ok(reclaimed?.job.folderId === other.job.folderId, "an expired lecture in a folder is reclaimed");

      // A final-attempt lecture whose lease lapsed cannot come back once
      // another lecture of its folder runs: no renewal, completion or failure.
      const lapsed = reclaimed!;
      await sql`update material_kg_jobs set attempts = max_attempts, lease_expires_at = now() - interval '1 second' where id = ${lapsed.job.id}`;
      const successor = await lectureKg.claimNextLectureKgJob({ workerId: "kg_successor" });
      ok(successor?.job.folderId === lapsed.job.folderId && successor.job.id !== lapsed.job.id, "the folder's next lecture starts");
      const [processing] = await sql`select kg_status from learning_materials where id = ${successor!.job.materialId}`;
      ok(processing.kg_status === "processing", "the claimed lecture shows processing");
      const lapsedFence = { jobId: lapsed.job.id, workerId: lapsed.workerId, leaseToken: lapsed.leaseToken };
      ok((await lectureKg.renewLectureKgLease(lapsedFence)) === false, "a lapsed lecture cannot renew its lease");
      ok((await lectureKg.completeLectureKgJobTx(getDb(), lapsedFence)) === false, "a lapsed lecture cannot complete");
    }

    // ── lecture KG: lock order against delete, and publication vs successor ──
    {
      const ownerId = "kg_order_owner";
      await seedUser(sql, ownerId);
      const materials = await import("../src/lib/materials/store");
      let seq = 0;
      async function lecture(folderId: string) {
        seq += 1;
        const materialId = `ord_mat_${seq}`;
        await sql`insert into learning_materials (id, owner_id, title, file_name, mime_type, byte_length, content_sha256, char_count, chunk_count, folder_id)
                  values (${materialId}, ${ownerId}, ${materialId}, ${`${materialId}.md`}, 'text/markdown', 10, ${`ord_sha_${seq}`}, 10, 1, ${folderId})`;
        await lectureKg.enqueueLectureKgJob(getDb(), { ownerId, materialId, folderId });
        return materialId;
      }
      async function folder(id: string) {
        await sql`insert into material_folders (id, owner_id, name, kind, created_at, updated_at)
                  values (${id}, ${ownerId}, ${id}, 'subject', now(), now())`;
      }
      // Nothing else is claimable while this block runs.
      await sql`update material_kg_jobs set status = 'completed', lease_owner = null, lease_token = null, lease_expires_at = null where status in ('queued', 'running')`;

      // A claim never waits on a material someone holds (a delete or move in
      // progress): it skips it, so the two cannot deadlock.
      await folder("ord_f0");
      const heldId = await lecture("ord_f0");
      {
        let release = () => {};
        let locked = () => {};
        const held = new Promise<void>((resolve) => { release = resolve; });
        const lockTaken = new Promise<void>((resolve) => { locked = resolve; });
        const holder = getDb().transaction(async (tx) => {
          await tx.execute(sqlTag`select id from learning_materials where id = ${heldId} for update`);
          locked();
          await held;
        });
        await lockTaken;
        const claiming = lectureKg.claimNextLectureKgJob({ workerId: "ord_skip" });
        const outcome = await Promise.race([
          claiming.then((claim) => (claim === undefined ? "skipped" : "claimed")),
          new Promise<string>((resolve) => setTimeout(() => resolve("waiting"), 2_000)),
        ]);
        ok(outcome === "skipped", `a claim skips a material another transaction holds (${outcome})`);
        release();
        await holder;
        await claiming;
      }
      const afterRelease = await lectureKg.claimNextLectureKgJob({ workerId: "ord_after" });
      ok(afterRelease?.job.materialId === heldId, "the lecture is claimed once the material is free");
      await sql`update material_kg_jobs set status = 'completed', lease_owner = null, lease_token = null, lease_expires_at = null where status in ('queued', 'running')`;

      // Claims raced against deleting the same queued lecture: no deadlock.
      let deadlocks = 0;
      for (let round = 0; round < 12; round += 1) {
        const folderId = `ord_race_${round}`;
        await folder(folderId);
        const materialId = await lecture(folderId);
        const results = await Promise.allSettled([
          lectureKg.claimNextLectureKgJob({ workerId: `ord_race_w${round}` }),
          materials.deleteMaterial(ownerId, materialId),
          lectureKg.claimNextLectureKgJob({ workerId: `ord_race_v${round}` }),
        ]);
        for (const result of results) {
          if (result.status === "rejected") {
            const code = (result.reason as { code?: string; cause?: { code?: string } })?.cause?.code ?? (result.reason as { code?: string })?.code;
            if (code === "40P01") deadlocks += 1;
            else throw result.reason;
          }
        }
        await sql`update material_kg_jobs set status = 'completed', lease_owner = null, lease_token = null, lease_expires_at = null where status = 'running'`;
      }
      ok(deadlocks === 0, `claims and deletes of one lecture never deadlock (${deadlocks})`);

      // A publication holds its folder: a successor lecture is not claimed
      // while it commits, even when the publisher's lease lapses meanwhile.
      await folder("ord_pub");
      const firstId = await lecture("ord_pub");
      const secondId = await lecture("ord_pub");
      const publisher = await lectureKg.claimNextLectureKgJob({ workerId: "ord_publisher" });
      ok(publisher?.job.materialId === firstId, "the folder's first lecture is claimed");
      const fence = { jobId: publisher!.job.id, workerId: publisher!.workerId, leaseToken: publisher!.leaseToken };
      await sql`update material_kg_jobs set lease_expires_at = now() + interval '1 second' where id = ${publisher!.job.id}`;
      let release = () => {};
      let locked = () => {};
      const held = new Promise<void>((resolve) => { release = resolve; });
      const lockTaken = new Promise<void>((resolve) => { locked = resolve; });
      const publication = getDb().transaction(async (tx) => {
        const live = await lectureKg.lockLectureKgPublication(tx, fence, { materialId: firstId, folderId: "ord_pub" });
        locked();
        await held;
        return live && (await lectureKg.completeLectureKgJobTx(tx, fence));
      });
      await lockTaken;
      await new Promise((resolve) => setTimeout(resolve, 1_500));
      await waitPastLease(sql, "material_kg_jobs", publisher!.job.id);
      const during = await lectureKg.claimNextLectureKgJob({ workerId: "ord_successor_early" });
      ok(during === undefined, "no successor is claimed while the folder's publication is open");
      release();
      ok((await publication) === true, "the publication that held its lease commits");
      const successor = await lectureKg.claimNextLectureKgJob({ workerId: "ord_successor" });
      ok(successor?.job.materialId === secondId, "the successor starts after the publication, from the new graph");

      // A publication that starts after its lease lapsed publishes nothing.
      const successorFence = { jobId: successor!.job.id, workerId: successor!.workerId, leaseToken: successor!.leaseToken };
      await sql`update material_kg_jobs set lease_expires_at = now() - interval '1 second' where id = ${successor!.job.id}`;
      const lapsedPublication = await getDb().transaction((tx) => lectureKg.lockLectureKgPublication(tx, successorFence, { materialId: secondId, folderId: "ord_pub" }));
      ok(lapsedPublication === false, "a lapsed lease cannot start a publication");

      // A failure recorded after waiting past the lease for the material
      // writes nothing: stale recovery owns the job then.
      {
        await folder("ord_fail");
        const failId = await lecture("ord_fail");
        await sql`update material_kg_jobs set status = 'completed', lease_owner = null, lease_token = null, lease_expires_at = null where status in ('queued', 'running') and material_id <> ${failId}`;
        const failing = await lectureKg.claimNextLectureKgJob({ workerId: "ord_failer" });
        ok(failing?.job.materialId === failId, "the lecture to fail is claimed");
        await sql`update material_kg_jobs set lease_expires_at = now() + interval '1 second' where id = ${failing!.job.id}`;
        let releaseMaterial = () => {};
        let materialLocked = () => {};
        const materialHeld = new Promise<void>((resolve) => { releaseMaterial = resolve; });
        const materialTaken = new Promise<void>((resolve) => { materialLocked = resolve; });
        const holder = getDb().transaction(async (tx) => {
          await tx.execute(sqlTag`select id from learning_materials where id = ${failId} for update`);
          materialLocked();
          await materialHeld;
        });
        await materialTaken;
        const failed = lectureKg.failLectureKgJob(
          { jobId: failing!.job.id, workerId: failing!.workerId, leaseToken: failing!.leaseToken },
          { category: "provider", retryable: true },
        );
        await new Promise((resolve) => setTimeout(resolve, 1_500));
        await waitPastLease(sql, "material_kg_jobs", failing!.job.id);
        releaseMaterial();
        await holder;
        ok((await failed).ok === false, "a failure after the lease lapsed is not recorded");
        const [job] = await sql`select status, attempts from material_kg_jobs where id = ${failing!.job.id}`;
        const [mat] = await sql`select kg_status from learning_materials where id = ${failId}`;
        ok(job.status === "running" && job.attempts === 1 && mat.kg_status === "processing", "job and material are unchanged");
      }
    }

    // ── every folder-graph rebuild waits for the folder's KG lock ───────────
    {
      const ownerId = "kg_rebuild_owner";
      await seedUser(sql, ownerId);
      const materials = await import("../src/lib/materials/store");
      const folders = await import("../src/lib/materials/folders");
      for (const id of ["rb_f1", "rb_f2"]) {
        await sql`insert into material_folders (id, owner_id, name, kind, created_at, updated_at)
                  values (${id}, ${ownerId}, ${id}, 'subject', now(), now())`;
      }
      let n = 0;
      async function file(folderId: string) {
        n += 1;
        const id = `rb_mat_${n}`;
        await sql`insert into learning_materials (id, owner_id, title, file_name, mime_type, byte_length, content_sha256, char_count, chunk_count, folder_id, position)
                  values (${id}, ${ownerId}, ${id}, ${`${id}.md`}, 'text/markdown', 10, ${`rb_sha_${n}`}, 10, 1, ${folderId}, ${n})`;
        return id;
      }
      const a = await file("rb_f1");
      const b = await file("rb_f1");
      const c = await file("rb_f1");
      // While a publication (or any rebuild) of rb_f1 holds its lock, each of
      // these waits, then completes once it is released.
      const operations: [string, () => Promise<unknown>][] = [
        ["delete a lecture", () => materials.deleteMaterial(ownerId, a)],
        ["reorder the folder", () => folders.reorderFolder(ownerId, "rb_f1", [c, b])],
        ["rename the folder", () => folders.renameFolder(ownerId, "rb_f1", "Renamed folder")],
        ["move a lecture out", () => folders.updateMaterialPlacement(ownerId, b, { folderId: "rb_f2" })],
      ];
      for (const [label, operation] of operations) {
        let release = () => {};
        let locked = () => {};
        const held = new Promise<void>((resolve) => { release = resolve; });
        const lockTaken = new Promise<void>((resolve) => { locked = resolve; });
        const holder = getDb().transaction(async (tx) => {
          await lectureKg.lockFolderGraphs(tx, ["rb_f1"]);
          locked();
          await held;
        });
        await lockTaken;
        let settled = false;
        const running = operation().then(() => { settled = true; });
        await new Promise((resolve) => setTimeout(resolve, 300));
        ok(!settled, `${label} waits for the folder's graph lock`);
        release();
        await holder;
        await running;
        ok(settled, `${label} completes after it`);
      }
      const [moved] = await sql`select folder_id from learning_materials where id = ${b}`;
      ok(moved.folder_id === "rb_f2", "the move applied");
    }

    // ── learning progress: one running job per learner ───────────────────────
    {
      const learners = ["lp_u1", "lp_u2"];
      for (const ownerId of learners) {
        await seedUser(sql, ownerId);
        const courseId = `${ownerId}_crs`;
        await seedCourse(sql, { id: courseId, ownerId, graphId: "g1" });
        for (let i = 1; i <= 3; i += 1) {
          const lessonId = `${ownerId}_lsn${i}`;
          await seedLesson(sql, { id: lessonId, courseId, ownerId });
          await progress.enqueueLearningProgressJob({ ownerId, courseId, lessonId, graphId: "g1" });
        }
      }

      const claims = await Promise.all(
        Array.from({ length: RACERS }, (_, index) => progress.claimNextLearningProgressJob({ workerId: `lp_w${index}` })),
      );
      const won = claims.filter((claim) => claim !== undefined);
      const owners = won.map((claim) => claim.job.ownerId);
      ok(won.length === learners.length, `racing claims start one progress job per learner (got ${won.length})`);
      ok(new Set(owners).size === owners.length, "no learner has two progress jobs running");

      const [oldest] = await sql`select id from learning_progress_jobs where owner_id = ${learners[0]} order by created_at asc limit 1`;
      ok(won.some((claim) => claim.job.id === oldest.id), "a learner's oldest submission runs first");

      const done = won.find((claim) => claim.job.ownerId === learners[0])!;
      const fence = { jobId: done.job.id, workerId: done.workerId, leaseToken: done.leaseToken };
      await progress.failLearningProgressJob(fence, { error: "test", category: "persistence", retryable: false });
      const next = await progress.claimNextLearningProgressJob({ workerId: "lp_next" });
      ok(next?.job.ownerId === learners[0], "the learner's next job is claimed once the first is done");
    }

    await resetTestDb(sql);
  } finally {
    await teardownTestDb(sql);
  }

  finish(NAME);
}

main().catch((error) => {
  process.stderr.write(`${error instanceof Error ? error.stack : String(error)}\n`);
  process.exit(1);
});
