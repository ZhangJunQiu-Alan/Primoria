import { sql } from "drizzle-orm";
import { getDb } from "../db/client";
import { failExhaustedLessonGenerationJobs } from "../courses/lesson-generation-jobs";
import { failExhaustedLearningProgressJobs } from "../courses/learning-progress-jobs";
import { failExhaustedExtractorJobs, reconcileMissingExtractorJobs } from "../courses/extractor-jobs";
import { failExhaustedProfileFactIntakeJobs } from "../learner-facts/intake-jobs";
import { failExhaustedLectureKgJobs } from "../materials/lecture-kg-jobs";
import { buildOnboardingCourseIfReady } from "../learner-profile/onboarding-course-readiness";
import { compactFinishedTutorRuns, pruneTutorRuns, recoverStaleTutorRuns, resolveRunRetentionDays } from "@primoria/agent/runtime/inline";
import { runWithBudget, type ExecutionBudget } from "../runtime/budget";
import { pruneChatAttachments } from "../chat-attachments/store";
import { pruneStaleUploadParts } from "../uploads/parts";
import { retireUnteachableMaterialGraphs } from "../materials/retire-graphs";
import { jobLog } from "./log";

// Periodic upkeep that the old long-running workers did on timers. Runs at the
// start of every sweep (Supabase Cron when work looks stuck, Vercel Cron daily).

const RECONCILE_BATCH_SIZE = 100;
const EXTRACTOR_RECONCILE_INTERVAL_SECONDS = 15 * 60;
const TUTOR_RUN_PRUNE_INTERVAL_SECONDS = 24 * 60 * 60;
const GRAPH_RETIRE_INTERVAL_SECONDS = 24 * 60 * 60;
/** A graph's retirement (locks, a rebuild or a reconciliation) starts only
 * with this much budget left. */
const GRAPH_RETIRE_BUDGET_MS = 15_000;
/** A course build after an expired onboarding intake is only started with
 * this much budget left (positioning + outline). */
const COURSE_BUILD_BUDGET_MS = 200_000;

export type MaintenanceSummary = {
  steps: Record<string, "ok" | "skipped" | "error">;
  expiredProfileIntakes: number;
  courseBuildsStarted: number;
  extractorJobsQueued: number;
  staleTutorRuns: number;
};

/** Claim a named periodic slot: true at most once per interval across all
 * instances (row in worker_heartbeats, keyed `maintenance:<name>`). */
export async function claimPeriodicSlot(name: string, intervalSeconds: number, holder: string): Promise<boolean> {
  const key = `maintenance:${name}`;
  const rows = await getDb().execute(sql`
    insert into worker_heartbeats (worker_type, worker_id, heartbeat_at, updated_at)
    values (${key}, ${holder}, now(), now())
    on conflict (worker_type) do update
      set worker_id = excluded.worker_id, heartbeat_at = now(), updated_at = now()
      where worker_heartbeats.heartbeat_at < now() - make_interval(secs => ${intervalSeconds})
    returning worker_type
  `);
  const list = Array.isArray(rows) ? rows : ((rows as { rows?: unknown[] }).rows ?? []);
  return list.length > 0;
}

/** Give a claimed slot back (the work stopped before it was done), so the
 * next sweep takes it up instead of waiting out the interval. */
export async function releasePeriodicSlot(name: string, holder: string): Promise<void> {
  await getDb().execute(sql`
    update worker_heartbeats set heartbeat_at = 'epoch', updated_at = now()
    where worker_type = ${`maintenance:${name}`} and worker_id = ${holder}
  `);
}

export async function runMaintenance({ budget, holder }: { budget: ExecutionBudget; holder: string }): Promise<MaintenanceSummary> {
  const summary: MaintenanceSummary = { steps: {}, expiredProfileIntakes: 0, courseBuildsStarted: 0, extractorJobsQueued: 0, staleTutorRuns: 0 };

  async function step(name: string, fn: () => Promise<"skipped" | void>) {
    try {
      summary.steps[name] = (await fn()) === "skipped" ? "skipped" : "ok";
    } catch (error) {
      summary.steps[name] = "error";
      jobLog("error", "maintenance step failed", { step: name, errorName: error instanceof Error ? error.name : "unknown_error" });
    }
  }

  // A tutor run whose instance died: requeue it if it produced nothing yet,
  // otherwise fail it with a visible error so the stream ends.
  await step("agentRun.recover", async () => {
    summary.staleTutorRuns = await recoverStaleTutorRuns();
  });

  // Jobs whose lease expired with no attempts left can never be claimed again.
  await step("lessonGeneration.expire", () => failExhaustedLessonGenerationJobs());
  await step("learningProgress.expire", () => failExhaustedLearningProgressJobs());
  await step("extractor.expire", () => failExhaustedExtractorJobs());
  await step("lectureKg.expire", async () => {
    await failExhaustedLectureKgJobs(RECONCILE_BATCH_SIZE);
  });

  await step("profileFactIntake.expire", async () => {
    const failed = await failExhaustedProfileFactIntakeJobs(RECONCILE_BATCH_SIZE);
    summary.expiredProfileIntakes = failed.length;
    // An expired onboarding intake must not block the learner's first course.
    // Builds that do not fit this sweep run when the learner next loads
    // onboarding (GET /api/onboarding rebuilds after a failed intake).
    for (const job of failed) {
      if (job.sourceKind !== "onboarding" || !budget.canStart(COURSE_BUILD_BUDGET_MS)) continue;
      summary.courseBuildsStarted += 1;
      // Under the sweep's budget: model calls stop before the platform would
      // kill the function, and the onboarding page's poll rebuilds after that.
      await runWithBudget(budget, () => buildOnboardingCourseIfReady(job.ownerId)).catch((error) => {
        jobLog("error", "course build after expired profile intake failed", {
          jobId: job.jobId,
          errorName: error instanceof Error ? error.name : "unknown_error",
        });
      });
    }
  });

  // Parts of uploads nobody finished (a closed tab, a failed ingest).
  await step("uploads.prune", async () => {
    await pruneStaleUploadParts(60);
  });

  await step("chatAttachments.prune", async () => {
    if (!(await claimPeriodicSlot("chat-attachment-prune", TUTOR_RUN_PRUNE_INTERVAL_SECONDS, holder))) return "skipped";
    await pruneChatAttachments();
  });

  // Finished runs release their checkpoints and inline image data as they
  // end; this catches the ones an instance did not (it died, or the release
  // failed). The cron tick asks for a sweep while any is left.
  await step("agentRun.release", async () => {
    await compactFinishedTutorRuns(200);
  });

  await step("agentRun.prune", async () => {
    if (!(await claimPeriodicSlot("agent-run-prune", TUTOR_RUN_PRUNE_INTERVAL_SECONDS, holder))) return "skipped";
    await pruneTutorRuns(resolveRunRetentionDays());
  });

  // Graphs the previous runtime kept teaching nothing lose the lessons that
  // can no longer be written (see retire-graphs.ts).
  // Under the sweep's budget; a batch it cuts short (or a full one) leaves
  // the slot to the next sweep.
  await step("materialGraphs.retire", async () => {
    const canStart = () => budget.canStart(GRAPH_RETIRE_BUDGET_MS);
    if (!canStart() || !(await claimPeriodicSlot("material-graph-retire", GRAPH_RETIRE_INTERVAL_SECONDS, holder))) return "skipped";
    let done = false;
    try {
      ({ done } = await retireUnteachableMaterialGraphs({ limit: RECONCILE_BATCH_SIZE, canStart }));
    } finally {
      if (!done) await releasePeriodicSlot("material-graph-retire", holder);
    }
  });

  await step("extractor.reconcile", async () => {
    if (!(await claimPeriodicSlot("extractor-reconcile", EXTRACTOR_RECONCILE_INTERVAL_SECONDS, holder))) return "skipped";
    summary.extractorJobsQueued = await reconcileMissingExtractorJobs(RECONCILE_BATCH_SIZE);
  });

  return summary;
}
