import { hostname } from "node:os";
import { randomBytes } from "node:crypto";
import { createIdleBackoff } from "@primoria/contracts/idle-backoff";
import { loadLocalEnv } from "../../scripts/load-local-env";

loadLocalEnv();

import { hasDatabaseUrl } from "../lib/db/client";
import { classifyGenerationError } from "../lib/ai/course-generation/generation-errors";
import {
  claimNextLearningProgressJob,
  failLearningProgressJob,
  failExhaustedLearningProgressJobs,
  renewLearningProgressLease,
  HEARTBEAT_INTERVAL_MS,
  type LearningProgressClaim,
} from "../lib/courses/learning-progress-jobs";
import { processLearningProgressJob } from "../lib/courses/learning-progress-processor";
import { startWorkerHeartbeat } from "../lib/courses/worker-health";
import { EXHAUSTED_LEASE_SWEEP_MS, getWorkerIdlePollIntervals, startWorkerTimer } from "../lib/courses/worker-polling";

// Long-running recoverable Learning-Progress Worker. Owned by the web package;
// after a learner finishes a lesson it updates concept mastery and records a
// next-step recommendation. Run with:
//   pnpm --filter @primoria/web worker:learning-progress
// A crashed worker's lease expires and another worker re-runs the (idempotent)
// job.

const WORKER_ID = `progress_worker_${hostname()}_${process.pid}_${randomBytes(3).toString("hex")}`;
const SHUTDOWN_GRACE_MS = 10_000;

const shutdownController = new AbortController();
const pollIntervals = getWorkerIdlePollIntervals();

function log(level: "info" | "warn" | "error", message: string, fields: Record<string, unknown> = {}) {
  const line = { ts: new Date().toISOString(), workerId: WORKER_ID, message, ...fields };
  const text = JSON.stringify(line);
  if (level === "error") console.error(text);
  else if (level === "warn") console.warn(text);
  else console.log(text);
}

// Non-overlapping recursive heartbeat: renews every 60s; on a failed renewal it
// stops (lease lost). Mirrors the lesson-generation worker.
function startHeartbeat(claim: LearningProgressClaim) {
  let stopped = false;
  let lost = false;
  let timer: ReturnType<typeof setTimeout> | undefined;

  const tick = async () => {
    if (stopped) return;
    let ok = false;
    let queryFailed = false;
    try {
      ok = await renewLearningProgressLease(claim.job.id, claim.workerId, claim.leaseToken);
    } catch (error) {
      log("warn", "heartbeat renewal threw", { jobId: claim.job.id, error: String(error) });
      queryFailed = true;
    }
    if (queryFailed) {
      if (!stopped) timer = setTimeout(tick, HEARTBEAT_INTERVAL_MS);
      return;
    }
    if (!ok) {
      lost = true;
      log("warn", "lease lost; stopping heartbeat", { jobId: claim.job.id });
      return;
    }
    if (!stopped) timer = setTimeout(tick, HEARTBEAT_INTERVAL_MS);
  };

  timer = setTimeout(tick, HEARTBEAT_INTERVAL_MS);

  return {
    stop() {
      stopped = true;
      if (timer) clearTimeout(timer);
    },
    isLost() {
      return lost;
    },
  };
}

async function processClaim(claim: LearningProgressClaim) {
  const { id: jobId, ownerId, courseId, lessonId, attempts } = claim.job;
  const fence = { jobId, workerId: claim.workerId, leaseToken: claim.leaseToken };
  const startedAt = Date.now();
  log("info", "claimed job", { jobId, courseId, lessonId, ownerId, attempt: attempts });
  const heartbeat = startHeartbeat(claim);

  try {
    const outcome = await processLearningProgressJob(claim);
    log("info", "job completed", { jobId, courseId, lessonId, decision: outcome.decisionKind, durationMs: Date.now() - startedAt });
  } catch (error) {
    const { category, retryable } = classifyGenerationError(error);
    const message = error instanceof Error ? error.message : String(error);
    if (category === "lease_lost") {
      log("warn", "job abandoned after lease loss", { jobId, courseId, lessonId, errorCategory: category });
      return;
    }
    log("error", "job attempt failed", { jobId, courseId, lessonId, errorCategory: category, retryable, error: message, durationMs: Date.now() - startedAt });
    const result = await failLearningProgressJob(fence, { error: message, category, retryable }).catch((failError) => {
      log("error", "failed to record job failure", { jobId, error: String(failError) });
      return { ok: false } as const;
    });
    if (result.ok) log("info", "job transition recorded", { jobId, status: result.status });
  } finally {
    heartbeat.stop();
  }
}

async function loop() {
  log("info", "learning progress worker started", { idlePollMs: pollIntervals.baseMs, idlePollMaxMs: pollIntervals.maxMs });
  const backoff = createIdleBackoff(pollIntervals);
  while (!shutdownController.signal.aborted) {
    let claim: LearningProgressClaim | undefined;
    try {
      claim = await claimNextLearningProgressJob({ workerId: WORKER_ID, expireExhausted: false });
    } catch (error) {
      log("error", "claim query failed", { error: String(error) });
      await backoff.wait(shutdownController.signal);
      continue;
    }
    if (!claim) {
      await backoff.wait(shutdownController.signal);
      continue;
    }
    backoff.reset();
    await processClaim(claim);
  }
  log("info", "learning progress worker stopped");
}

function installSignalHandlers() {
  const shutdown = (signal: string) => {
    if (shutdownController.signal.aborted) return;
    log("info", "shutdown signal received; draining", { signal });
    shutdownController.abort();
    setTimeout(() => {
      log("info", "grace window elapsed; exiting");
      process.exit(0);
    }, SHUTDOWN_GRACE_MS).unref();
  };
  process.on("SIGTERM", () => shutdown("SIGTERM"));
  process.on("SIGINT", () => shutdown("SIGINT"));
}

async function main() {
  if (!hasDatabaseUrl()) {
    log("error", "DATABASE_URL is not configured; learning progress worker cannot start");
    process.exit(1);
  }
  installSignalHandlers();
  const stopHeartbeat = startWorkerHeartbeat(["learningProgress"], WORKER_ID, (error) => {
    log("warn", "worker heartbeat write failed", { error: String(error) });
  });
  const stopLeaseSweep = startWorkerTimer(failExhaustedLearningProgressJobs, EXHAUSTED_LEASE_SWEEP_MS, (error) => {
    log("error", "exhausted lease sweep failed", { error: String(error) });
  });
  try {
    await loop();
  } finally {
    await Promise.all([stopLeaseSweep(), stopHeartbeat()]);
  }
  process.exit(0);
}

main().catch((error) => {
  log("error", "worker crashed", { error: String(error) });
  process.exit(1);
});
