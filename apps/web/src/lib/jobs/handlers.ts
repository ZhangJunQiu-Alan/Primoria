import type { GenerationErrorCategory } from "../ai/course-generation/generation-errors";
import { recordLearningEvent } from "../learning-events/store";
import {
  claimNextLessonGenerationJob,
  failLessonGenerationJob,
  renewLessonGenerationLease,
  yieldLessonGenerationJob,
  HEARTBEAT_INTERVAL_MS as LESSON_HEARTBEAT_MS,
} from "../courses/lesson-generation-jobs";
import { processLessonGenerationJob, type ProcessLessonJobOutcome } from "../courses/lesson-generation-processor";
import {
  claimNextLearningProgressJob,
  failLearningProgressJob,
  renewLearningProgressLease,
  HEARTBEAT_INTERVAL_MS as PROGRESS_HEARTBEAT_MS,
} from "../courses/learning-progress-jobs";
import { processLearningProgressJob } from "../courses/learning-progress-processor";
import {
  claimNextExtractorJob,
  failExtractorJob,
  renewExtractorLease,
  HEARTBEAT_INTERVAL_MS as EXTRACTOR_HEARTBEAT_MS,
} from "../courses/extractor-jobs";
import { processExtractorJob } from "../courses/extractor-processor";
import {
  claimNextProfileFactIntakeJob,
  failProfileFactIntakeJob,
  renewProfileFactIntakeLease,
  PROFILE_INTAKE_HEARTBEAT_INTERVAL_MS,
} from "../learner-facts/intake-jobs";
import { processProfileFactIntakeJob } from "../learner-facts/intake-processor";
import {
  claimNextLectureKgJob,
  failLectureKgJob,
  renewLectureKgLease,
  LECTURE_KG_HEARTBEAT_INTERVAL_MS,
} from "../materials/lecture-kg-jobs";
import { processLectureKgJob } from "../materials/lecture-kg-processor";
import { buildOnboardingCourseIfReady } from "../learner-profile/onboarding-course-readiness";
import { claimNextTutorRun, executeTutorRun, type TutorRunOutcome } from "@primoria/agent/runtime/inline";
import type { JobOutcome } from "./executor";
import type { JobQueueName } from "../courses/job-queue-health";
import { currentBudget } from "../runtime/budget";
import { COURSE_BUILD_TIMEOUT_MS } from "../courses/course-build-timeouts";
import { jobLog } from "./log";

// One handler per job table. The executor owns the loop, the lease heartbeat
// and the time budget; a handler only knows how to claim, process and record
// the outcome of its own jobs.

export type JobFailure = { error: string; category: GenerationErrorCategory; retryable: boolean };
export type TransitionResult = { ok: false } | { ok: true; status: "queued" | "failed" };

export type ClaimedJob = {
  jobId: string;
  /** Log fields that identify the job (never secrets or content). */
  fields: Record<string, unknown>;
  heartbeatIntervalMs: number;
  renewLease(): Promise<boolean>;
  /** A job that records its own outcome (tutor runs) returns it. */
  process(): Promise<void | JobOutcome>;
  fail(failure: JobFailure): Promise<TransitionResult>;
  /** Work unblocked by the recorded outcome (process or fail may arrange
   * it). The job no longer holds its lease then, so the executor runs it
   * after the heartbeat stops, bounded by the slice only. */
  followUp?(): Promise<void>;
  /** Present for jobs that checkpoint and may continue in a later slice. */
  yield?: () => Promise<TransitionResult>;
};

export type JobQueueHandler = {
  queue: JobQueueName;
  /** Minimum execution budget left (ms) before a job of this queue may start.
   * Covers the queue's worst-case single-job runtime when it cannot yield. */
  minBudgetMs: number;
  claim(workerId: string): Promise<ClaimedJob | undefined>;
};

// course.generated is emitted once per course after its first lesson publishes.
// A deterministic id + ON CONFLICT DO NOTHING keeps it idempotent; logging
// never rolls back a published lesson.
async function emitCourseGeneratedOnce(outcome: ProcessLessonJobOutcome) {
  try {
    await recordLearningEvent({
      type: "course.generated",
      id: `course_generated_${outcome.courseId}`,
      ownerId: outcome.ownerId,
      courseId: outcome.courseId,
      graphId: outcome.graphId,
      topic: outcome.topic,
      source: "cold_start",
    });
  } catch (error) {
    jobLog("warn", "course.generated emission failed", { courseId: outcome.courseId, errorName: errorName(error) });
  }
}

function errorName(error: unknown) {
  return error instanceof Error ? error.name : "unknown_error";
}

const lessonGeneration: JobQueueHandler = {
  queue: "lessonGeneration",
  // Planning is the longest single step that cannot checkpoint part-way.
  minBudgetMs: 100_000,
  async claim(workerId) {
    const claim = await claimNextLessonGenerationJob({ workerId, expireExhausted: false });
    if (!claim) return undefined;
    const { id: jobId, courseId, lessonId, attempts, sliceCount } = claim.job;
    const fence = { jobId, workerId: claim.workerId, leaseToken: claim.leaseToken };
    return {
      jobId,
      fields: { courseId, lessonId, attempt: attempts, slice: sliceCount + 1 },
      heartbeatIntervalMs: LESSON_HEARTBEAT_MS,
      renewLease: () => renewLessonGenerationLease(jobId, claim.workerId, claim.leaseToken),
      async process() {
        const outcome = await processLessonGenerationJob(claim);
        await emitCourseGeneratedOnce(outcome);
      },
      fail: (failure) => failLessonGenerationJob(fence, failure),
      yield: () => yieldLessonGenerationJob(fence),
    };
  },
};

const learningProgress: JobQueueHandler = {
  queue: "learningProgress",
  minBudgetMs: 30_000,
  async claim(workerId) {
    const claim = await claimNextLearningProgressJob({ workerId, expireExhausted: false });
    if (!claim) return undefined;
    const { id: jobId, courseId, lessonId, attempts } = claim.job;
    const fence = { jobId, workerId: claim.workerId, leaseToken: claim.leaseToken };
    return {
      jobId,
      fields: { courseId, lessonId, attempt: attempts },
      heartbeatIntervalMs: PROGRESS_HEARTBEAT_MS,
      renewLease: () => renewLearningProgressLease(jobId, claim.workerId, claim.leaseToken),
      async process() {
        await processLearningProgressJob(claim);
      },
      fail: (failure) => failLearningProgressJob(fence, failure),
    };
  },
};

const extractor: JobQueueHandler = {
  queue: "extractor",
  // One distillation call (90 s deadline) plus reads and writes.
  minBudgetMs: 110_000,
  async claim(workerId) {
    const claim = await claimNextExtractorJob({ workerId, expireExhausted: false });
    if (!claim) return undefined;
    const { id: jobId, courseId, lessonId, attempts } = claim.job;
    const fence = { jobId, workerId: claim.workerId, leaseToken: claim.leaseToken };
    return {
      jobId,
      fields: { courseId, lessonId, attempt: attempts },
      heartbeatIntervalMs: EXTRACTOR_HEARTBEAT_MS,
      renewLease: () => renewExtractorLease(jobId, claim.workerId, claim.leaseToken),
      async process() {
        await processExtractorJob(claim);
      },
      fail: (failure) => failExtractorJob(fence, failure),
    };
  },
};

const profileFactIntake: JobQueueHandler = {
  queue: "profileFactIntake",
  // Intake (30 s) then, for onboarding, the course build it unblocks
  // (positioning + outline, bounded at 180 s).
  minBudgetMs: 230_000,
  async claim(workerId) {
    const claim = await claimNextProfileFactIntakeJob({ workerId });
    if (!claim) return undefined;
    const { id: jobId, ownerId, sourceKind, attempts } = claim.job;
    const fence = { jobId, workerId: claim.workerId, leaseToken: claim.leaseToken };
    // The course build an onboarding intake unblocks, run once the intake's
    // own outcome is recorded.
    let unblocked: (() => Promise<void>) | undefined;
    return {
      jobId,
      fields: { sourceKind, attempt: attempts },
      heartbeatIntervalMs: PROFILE_INTAKE_HEARTBEAT_INTERVAL_MS,
      renewLease: () => renewProfileFactIntakeLease(jobId, claim.workerId, claim.leaseToken),
      async process() {
        await processProfileFactIntakeJob(claim, undefined, { buildCourse: false });
        if (sourceKind === "onboarding") unblocked = async () => { await buildOnboardingCourseIfReady(ownerId); };
      },
      async fail(failure) {
        const result = await failProfileFactIntakeJob(fence, failure);
        if (!result.ok) return result;
        // A failed onboarding intake must not block the course: build from what
        // the learner already gave, with time for a whole build left; otherwise
        // (and when the build stops at the budget) the onboarding page's poll
        // rebuilds it.
        if (result.status === "failed" && sourceKind === "onboarding") {
          unblocked = async () => {
            if (failure.category !== "budget" && currentBudget()?.canStart(COURSE_BUILD_TIMEOUT_MS)) {
              await buildOnboardingCourseIfReady(ownerId);
            } else {
              jobLog("info", "course build after profile intake failure left to the onboarding page", { jobId });
            }
          };
        }
        return { ok: true, status: result.status };
      },
      followUp: () => unblocked?.() ?? Promise.resolve(),
    };
  },
};

const lectureKg: JobQueueHandler = {
  queue: "lectureKg",
  // Graph build (120 s) + ordering (20 s) + embeddings and writes.
  minBudgetMs: 200_000,
  async claim(workerId) {
    const claim = await claimNextLectureKgJob({ workerId });
    if (!claim) return undefined;
    const { id: jobId, materialId, attempts } = claim.job;
    const fence = { jobId, workerId: claim.workerId, leaseToken: claim.leaseToken };
    return {
      jobId,
      fields: { materialId, attempt: attempts },
      heartbeatIntervalMs: LECTURE_KG_HEARTBEAT_INTERVAL_MS,
      renewLease: () => renewLectureKgLease(fence),
      async process() {
        await processLectureKgJob(claim);
      },
      fail: ({ category, retryable }) => failLectureKgJob(fence, { category, retryable }),
    };
  },
};

// Tutor runs normally execute inside the chat request that created them. The
// executor only sees retries and runs whose request died before claiming them.
// The agent runtime heartbeats its own lease and records every outcome, and
// stops (recording a retryable failure) when the job budget aborts.
const agentRun: JobQueueHandler = {
  queue: "agentRun",
  // Model turns (each up to 120 s) plus tools.
  minBudgetMs: 180_000,
  async claim(workerId) {
    const run = await claimNextTutorRun(workerId);
    if (!run) return undefined;
    return {
      jobId: run.id,
      fields: { attempt: run.attempts },
      heartbeatIntervalMs: 60_000,
      renewLease: async () => true,
      async process() {
        const outcome = await executeTutorRun(run, { signal: currentBudget()?.signal });
        jobLog("info", "tutor run executed", { runId: run.id, outcome });
        return TUTOR_OUTCOMES[outcome];
      },
      fail: async () => ({ ok: true, status: "failed" }),
    };
  },
};

const TUTOR_OUTCOMES: Record<TutorRunOutcome, JobOutcome> = {
  completed: "completed",
  cancelled: "completed",
  failed: "failed",
  queued: "requeued",
  lost: "lost",
  shutdown: "lost",
};

/** Claim order: the jobs a learner is actively waiting on come first. */
export const JOB_QUEUE_HANDLERS: readonly JobQueueHandler[] = [
  agentRun,
  profileFactIntake,
  learningProgress,
  lessonGeneration,
  lectureKg,
  extractor,
];

export function isJobQueueName(value: unknown): value is JobQueueName {
  return typeof value === "string" && JOB_QUEUE_HANDLERS.some((handler) => handler.queue === value);
}
