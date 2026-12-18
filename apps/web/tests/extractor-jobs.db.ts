#!/usr/bin/env tsx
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

const NAME = "extractor-jobs.db";

async function main() {
  if (skipWithoutTestDb(NAME)) return;
  const sql = await setupTestDb();
  const store = await import("../src/lib/courses/extractor-jobs");
  const intakeStore = await import("../src/lib/learner-facts/intake-jobs");
  const { getDb } = await import("../src/lib/db/client");

  let seq = 0;
  async function freshLesson() {
    seq += 1;
    const ownerId = `eu_${seq}`;
    const courseId = `ecrs_${seq}`;
    const lessonId = `elsn_${seq}`;
    await seedUser(sql, ownerId);
    await seedCourse(sql, { id: courseId, ownerId, graphId: `eg_${seq}` });
    await seedLesson(sql, { id: lessonId, courseId, ownerId });
    return { ownerId, courseId, lessonId };
  }

  try {
    await resetTestDb(sql);

    // ── enqueue + idempotency ────────────────────────────────────────────────
    {
      const { ownerId, courseId, lessonId } = await freshLesson();
      const e1 = await store.enqueueExtractorJob({ ownerId, courseId, lessonId, graphId: "g1" });
      ok(e1.kind === "queued", "enqueue creates one queued extractor job");
      const e2 = await store.enqueueExtractorJob({ ownerId, courseId, lessonId, graphId: "g1" });
      ok(e2.kind === "queued" && e2.job.id === e1.job.id, "repeated enqueue returns the same job");
    }

    // ── claim / lease / fencing / complete ───────────────────────────────────
    {
      const { ownerId, courseId, lessonId } = await freshLesson();
      await store.enqueueExtractorJob({ ownerId, courseId, lessonId });

      const [c1, c2] = await Promise.all([
        store.claimNextExtractorJob({ workerId: "wa" }),
        store.claimNextExtractorJob({ workerId: "wb" }),
      ]);
      const winners = [c1, c2].filter((c) => c?.job.lessonId === lessonId);
      ok(winners.length === 1, "exactly one worker wins the concurrent claim");
      const claim1 = winners[0]!;
      ok(claim1.job.attempts === 1, "claim increments attempts to 1");

      const reclaimActive = await store.claimNextExtractorJob({ workerId: "wc" });
      ok(!reclaimActive || reclaimActive.job.id !== claim1.job.id, "active lease cannot be reclaimed");

      ok(await store.renewExtractorLease(claim1.job.id, claim1.workerId, claim1.leaseToken), "heartbeat renews active lease");

      // Expire + reclaim with a new token.
      await sql`update extractor_jobs set lease_expires_at = now() - interval '1 second' where id=${claim1.job.id}`;
      const claim2 = await store.claimNextExtractorJob({ workerId: "wd" });
      ok(claim2?.job.id === claim1.job.id, "expired lease can be reclaimed");
      ok(claim2!.leaseToken !== claim1.leaseToken, "reclaim generates a new lease token");
      ok(claim2!.job.attempts === 2, "reclaim increments attempts");

      // Stale token can do nothing.
      const stale = { jobId: claim1.job.id, workerId: claim1.workerId, leaseToken: claim1.leaseToken };
      ok(!(await store.renewExtractorLease(stale.jobId, stale.workerId, stale.leaseToken)), "old token cannot heartbeat");
      ok((await store.completeExtractorJob(stale)).ok === false, "old token cannot complete");

      // Active token completes.
      const fresh2 = { jobId: claim2!.job.id, workerId: "wd", leaseToken: claim2!.leaseToken };
      ok((await store.completeExtractorJob(fresh2)).ok === true, "active token completes the job");
      const [doneRow] = await sql`select status, completed_at from extractor_jobs where id=${claim2!.job.id}`;
      ok(doneRow.status === "completed" && doneRow.completed_at !== null, "completed job is marked done");
      const reclaimCompleted = await store.claimNextExtractorJob({ workerId: "we" });
      ok(!reclaimCompleted || reclaimCompleted.job.id !== claim2!.job.id, "completed job cannot be reclaimed");

      // Re-enqueue of a completed lesson does not re-run.
      const reEnqueue = await store.enqueueExtractorJob({ ownerId, courseId, lessonId });
      ok(reEnqueue.kind === "completed", "completed extraction is not re-run on re-enqueue");
    }

    // ── a write that waited past its lease behind an enqueue's lock-only
    //    hold on the running job changes nothing ──────────────────────────────
    {
      for (const op of ["renew", "complete", "fail"] as const) {
        const { ownerId, courseId, lessonId } = await freshLesson();
        await store.enqueueExtractorJob({ ownerId, courseId, lessonId });
        const claim = await store.claimNextExtractorJob({ workerId: `lapse_${op}` });
        ok(claim?.job.lessonId === lessonId, `the job is claimed (${op})`);
        const fence = { jobId: claim!.job.id, workerId: claim!.workerId, leaseToken: claim!.leaseToken };
        await sql`update extractor_jobs set lease_expires_at = now() + interval '1 second' where id = ${fence.jobId}`;
        const [{ lease_expires_at: leaseBefore }] = await sql`select lease_expires_at from extractor_jobs where id = ${fence.jobId}`;
        let release = () => {};
        let locked = () => {};
        const held = new Promise<void>((resolve) => { release = resolve; });
        const lockTaken = new Promise<void>((resolve) => { locked = resolve; });
        const holder = getDb().transaction(async (tx) => {
          const again = await store.enqueueExtractorJob({ ownerId, courseId, lessonId }, tx);
          ok(again.kind === "running", `the enqueue finds the running job (${op})`);
          locked();
          await held;
        });
        await lockTaken;
        const writing: Promise<boolean> = op === "renew"
          ? store.renewExtractorLease(fence.jobId, fence.workerId, fence.leaseToken)
          : op === "complete"
            ? store.completeExtractorJob(fence).then((result) => result.ok)
            : store.failExtractorJob(fence, { error: "late", category: "provider", retryable: true }).then((result) => result.ok);
        await new Promise((resolve) => setTimeout(resolve, 1_500));
        await waitPastLease(sql, "extractor_jobs", fence.jobId);
        release();
        await holder;
        ok((await writing) === false, `a lease that lapsed behind the enqueue cannot ${op}`);
        const [after] = await sql`select status, lease_expires_at from extractor_jobs where id = ${fence.jobId}`;
        ok(
          after.status === "running" && new Date(after.lease_expires_at).getTime() === new Date(leaseBefore).getTime(),
          `the job is unchanged (${op}: ${after.status})`,
        );
        // Out of the way of the next claim (an expired running job is reclaimable).
        await sql`update extractor_jobs set status = 'completed', lease_owner = null, lease_token = null, lease_expires_at = null where id = ${fence.jobId}`;
      }
    }

    // ── retryable failure requeues; exhausted budget fails permanently ────────
    {
      const { ownerId, courseId, lessonId } = await freshLesson();
      await store.enqueueExtractorJob({ ownerId, courseId, lessonId });
      const claim = await store.claimNextExtractorJob({ workerId: "wf" });
      const fence = { jobId: claim!.job.id, workerId: claim!.workerId, leaseToken: claim!.leaseToken };
      const r1 = await store.failExtractorJob(fence, { error: "boom", category: "provider", retryable: true });
      ok(r1.ok && r1.status === "queued", "retryable failure with budget requeues");

      const claim2 = await store.claimNextExtractorJob({ workerId: "wg" });
      ok(claim2?.job.id === claim!.job.id && claim2!.job.attempts === 2, "requeued job is re-claimable at attempt 2");
      const fence2 = { jobId: claim2!.job.id, workerId: claim2!.workerId, leaseToken: claim2!.leaseToken };
      const r2 = await store.failExtractorJob(fence2, { error: "boom again", category: "provider", retryable: true });
      ok(r2.ok && r2.status === "failed", "retryable failure with no budget fails permanently");
    }

    // ── reconciliation repairs a durable completion with no job ──────────────
    {
      const { ownerId, courseId, lessonId } = await freshLesson();
      await sql`
        insert into learning_events (id, owner_id, type, course_id, lesson_id, graph_id, payload)
        values (${`lesson_completed_${lessonId}`}, ${ownerId}, 'lesson.completed', ${courseId}, ${lessonId}, 'g-reconcile', '{}'::jsonb)
      `;
      ok(await store.reconcileMissingExtractorJobs(100) === 1, "reconciliation queues a missing extractor job");
      ok(await store.reconcileMissingExtractorJobs(100) === 0, "reconciliation is idempotent");
      const [job] = await sql`select status, graph_id from extractor_jobs where lesson_id=${lessonId}`;
      ok(job.status === "queued" && job.graph_id === "g-reconcile", "reconciled job preserves completion context");
    }

    // ── profile intake enqueue / claim / fence / raw-text cleanup ───────────
    {
      const ownerId = "profile_intake_owner_1";
      await seedUser(sql, ownerId);
      const e1 = await intakeStore.enqueueProfileFactIntakeJob({
        ownerId,
        sourceKind: "settings",
        sourceText: "I am interested in algorithms.",
      });
      const e2 = await intakeStore.enqueueProfileFactIntakeJob({
        ownerId,
        sourceKind: "settings",
        sourceText: "I am interested in algorithms.",
      });
      ok(e1.job.id === e2.job.id, "profile intake repeated enqueue reuses the active job");
      let busy = false;
      try {
        await intakeStore.enqueueProfileFactIntakeJob({
          ownerId,
          sourceKind: "onboarding",
          sourceText: "A different introduction must not replace the Settings job.",
        });
      } catch (error) {
        busy = error instanceof intakeStore.ProfileFactIntakeBusyError;
      }
      ok(busy, "a different active intake cannot replace queued text or change its source kind");

      const [a, b] = await Promise.all([
        intakeStore.claimNextProfileFactIntakeJob({ workerId: "profile-wa" }),
        intakeStore.claimNextProfileFactIntakeJob({ workerId: "profile-wb" }),
      ]);
      const winners = [a, b].filter((claim) => claim?.job.id === e1.job.id);
      ok(winners.length === 1, "exactly one worker wins a profile intake claim");
      const claim = winners[0]!;
      const staleFence = { jobId: claim.job.id, workerId: "wrong-worker", leaseToken: claim.leaseToken };
      ok(!(await intakeStore.completeProfileFactIntakeJobTx(getDb(), staleFence, { added: 1, reinforced: 0, skipped: 0 })), "stale profile intake fence cannot complete");
      const fence = { jobId: claim.job.id, workerId: claim.workerId, leaseToken: claim.leaseToken };
      ok(await intakeStore.completeProfileFactIntakeJobTx(getDb(), fence, { added: 1, reinforced: 0, skipped: 0 }), "active profile intake fence completes");
      const [completed] = await sql`select status, source_text, result from profile_fact_intake_jobs where id=${claim.job.id}`;
      ok(completed.status === "completed" && completed.source_text === null, "successful profile intake clears raw source text");
      ok(Number(completed.result.added) === 1, "successful profile intake stores result counts");
    }

    // ── a profile intake write that waited past its lease behind a repeated
    //    enqueue's lock-only hold changes nothing ────────────────────────────
    {
      const ownerId = "profile_intake_owner_lapse";
      await seedUser(sql, ownerId);
      for (const op of ["renew", "complete", "completeTx", "fail"] as const) {
        const sourceText = `I like proofs (${op}).`;
        await intakeStore.enqueueProfileFactIntakeJob({ ownerId, sourceKind: "settings", sourceText });
        const claim = await intakeStore.claimNextProfileFactIntakeJob({ workerId: `profile_lapse_${op}` });
        ok(claim?.job.ownerId === ownerId, `the intake is claimed (${op})`);
        const fence = { jobId: claim!.job.id, workerId: claim!.workerId, leaseToken: claim!.leaseToken };
        await sql`update profile_fact_intake_jobs set lease_expires_at = now() + interval '1 second' where id = ${fence.jobId}`;
        const [{ lease_expires_at: leaseBefore }] = await sql`select lease_expires_at from profile_fact_intake_jobs where id = ${fence.jobId}`;
        let release = () => {};
        let locked = () => {};
        const held = new Promise<void>((resolve) => { release = resolve; });
        const lockTaken = new Promise<void>((resolve) => { locked = resolve; });
        // What a repeated enqueue of the same text does: lock the running job
        // and leave it as it is.
        const holder = sql.begin(async (tx) => {
          const [row] = await tx`select status from profile_fact_intake_jobs where owner_id = ${ownerId} and status in ('queued', 'running') for update`;
          ok(row?.status === "running", `the enqueue finds the running intake (${op})`);
          locked();
          await held;
        });
        await lockTaken;
        const result = { added: 1, reinforced: 0, skipped: 0 };
        const writing: Promise<boolean> = op === "renew"
          ? intakeStore.renewProfileFactIntakeLease(fence.jobId, fence.workerId, fence.leaseToken)
          : op === "complete"
            // As the processor completes: fence first, then the completion.
            ? getDb().transaction(async (tx) =>
                (await intakeStore.lockProfileFactIntakeFence(tx, fence)) && (await intakeStore.completeProfileFactIntakeJobTx(tx, fence, result)))
            : op === "completeTx"
              ? getDb().transaction((tx) => intakeStore.completeProfileFactIntakeJobTx(tx, fence, result))
              : intakeStore.failProfileFactIntakeJob(fence, { error: "late", category: "provider", retryable: true }).then((outcome) => outcome.ok);
        await new Promise((resolve) => setTimeout(resolve, 1_500));
        await waitPastLease(sql, "profile_fact_intake_jobs", fence.jobId);
        release();
        await holder;
        ok((await writing) === false, `a lease that lapsed behind the enqueue cannot ${op} the intake`);
        const [after] = await sql`select status, result, source_text, lease_expires_at from profile_fact_intake_jobs where id = ${fence.jobId}`;
        ok(
          after.status === "running" && after.result === null && after.source_text === sourceText &&
            new Date(after.lease_expires_at).getTime() === new Date(leaseBefore).getTime(),
          `the intake is unchanged (${op}: ${after.status})`,
        );
        await sql`update profile_fact_intake_jobs set status = 'completed', source_text = null, lease_owner = null, lease_token = null, lease_expires_at = null where id = ${fence.jobId}`;
      }
    }

    // ── profile intake retries twice, then fails and clears source ───────────
    {
      const ownerId = "profile_intake_owner_2";
      await seedUser(sql, ownerId);
      const enqueued = await intakeStore.enqueueProfileFactIntakeJob({
        ownerId,
        sourceKind: "settings",
        sourceText: "I prefer concise explanations.",
      });
      const claim1 = await intakeStore.claimNextProfileFactIntakeJob({ workerId: "profile-wc" });
      const first = await intakeStore.failProfileFactIntakeJob(
        { jobId: enqueued.job.id, workerId: claim1!.workerId, leaseToken: claim1!.leaseToken },
        { error: "provider unavailable", category: "provider", retryable: true },
      );
      ok(first.ok && first.status === "queued", "profile intake retryable first failure requeues");
      const claim2 = await intakeStore.claimNextProfileFactIntakeJob({ workerId: "profile-wd" });
      const second = await intakeStore.failProfileFactIntakeJob(
        { jobId: enqueued.job.id, workerId: claim2!.workerId, leaseToken: claim2!.leaseToken },
        { error: "provider unavailable", category: "provider", retryable: true },
      );
      ok(second.ok && second.status === "failed", "profile intake second failure is permanent");
      const [failed] = await sql`select status, source_text from profile_fact_intake_jobs where id=${enqueued.job.id}`;
      ok(failed.status === "failed" && failed.source_text === null, "permanent profile intake failure clears raw source text");
    }

    // ── skip cancels an active onboarding job atomically ────────────────────
    {
      const ownerId = "profile_intake_owner_3";
      await seedUser(sql, ownerId);
      const enqueued = await intakeStore.enqueueProfileFactIntakeJob({
        ownerId,
        sourceKind: "onboarding",
        sourceText: "I study at university.",
      });
      await intakeStore.skipOnboardingProfileFactIntake(ownerId);
      const [job] = await sql`select status, source_text from profile_fact_intake_jobs where id=${enqueued.job.id}`;
      const [profile] = await sql`select facts_intake_status, facts_intake_job_id from learner_profiles where owner_id=${ownerId}`;
      ok(job.status === "failed" && job.source_text === null, "skip cancels the active onboarding job and clears raw text");
      ok(profile.facts_intake_status === "skipped" && profile.facts_intake_job_id === null, "skip records a terminal profile intake state");
    }

    // ── an expired final lease becomes a fenced permanent failure ───────────
    {
      const ownerId = "profile_intake_owner_4";
      await seedUser(sql, ownerId);
      const enqueued = await intakeStore.enqueueProfileFactIntakeJob({
        ownerId,
        sourceKind: "onboarding",
        sourceText: "I am interested in graph algorithms.",
      });
      const first = await intakeStore.claimNextProfileFactIntakeJob({ workerId: "profile-we" });
      await sql`update profile_fact_intake_jobs set lease_expires_at=now() - interval '1 second' where id=${first!.job.id}`;
      const second = await intakeStore.claimNextProfileFactIntakeJob({ workerId: "profile-wf" });
      await sql`update profile_fact_intake_jobs set lease_expires_at=now() - interval '1 second' where id=${second!.job.id}`;
      const exhausted = await intakeStore.failExhaustedProfileFactIntakeJobs();
      ok(exhausted.some((job) => job.jobId === enqueued.job.id), "expired final profile intake lease is recovered");
      const [job] = await sql`select status, source_text from profile_fact_intake_jobs where id=${enqueued.job.id}`;
      const [profile] = await sql`select facts_intake_status from learner_profiles where owner_id=${ownerId}`;
      ok(job.status === "failed" && job.source_text === null, "expired final lease clears raw source text");
      ok(profile.facts_intake_status === "failed", "expired onboarding intake releases course readiness");
    }

    finish(NAME);
  } finally {
    await teardownTestDb(sql);
  }
}

main();
