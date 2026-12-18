import { randomBytes } from "node:crypto";
import { sql } from "drizzle-orm";
import { getDb } from "../db/client";
import { classifyGenerationError, LeaseLostError } from "../ai/course-generation/generation-errors";
import {
  createExecutionBudget,
  deadlineReached,
  isBudgetExhaustedError,
  runWithBudget,
  type ExecutionBudget,
} from "../runtime/budget";
import type { JobQueueName } from "../courses/job-queue-health";
import { JOB_QUEUE_HANDLERS, type ClaimedJob, type JobQueueHandler } from "./handlers";
import { executorContext } from "./context";
import { jobLog } from "./log";

// The serverless job executor. One invocation of /api/internal/jobs/run (or of
// the sweep) runs one "slice": it claims and processes jobs one at a time until
// no job is claimable or its time budget is spent. A job interrupted by the
// budget is yielded (lesson generation, which checkpoints) or requeued, and the
// slice hands over to a fresh invocation, so work continues past any single
// function's time limit.

export const DEFAULT_SLICE_SOFT_MS = 240_000;
export const DEFAULT_SLICE_HARD_MS = 270_000;

function positiveIntEnv(name: string, fallback: number) {
  const value = Number(process.env[name] ?? "");
  return Number.isInteger(value) && value > 0 ? value : fallback;
}

/** Budget for one executor invocation, measured from the request's arrival
 * (`startedAt`, the proxy's stamp; now when absent), so time spent before the
 * handler ran is not counted twice against the 300 s function limit. The
 * defaults, also the most an override may set, leave 30 s of it to record
 * outcomes and hand over. */
export function createSliceBudget({ startedAt }: { startedAt?: number } = {}): ExecutionBudget {
  const hardMs = Math.min(positiveIntEnv("PRIMORIA_JOB_SLICE_HARD_MS", DEFAULT_SLICE_HARD_MS), DEFAULT_SLICE_HARD_MS);
  const softMs = Math.min(positiveIntEnv("PRIMORIA_JOB_SLICE_SOFT_MS", DEFAULT_SLICE_SOFT_MS), DEFAULT_SLICE_SOFT_MS, hardMs);
  return createExecutionBudget({ softMs, hardMs, ...(startedAt !== undefined ? { startedAt } : {}) });
}

export function newExecutorWorkerId() {
  return `executor_${process.env.VERCEL_REGION ?? "local"}_${randomBytes(6).toString("hex")}`;
}

// ── Lease heartbeat ─────────────────────────────────────────────────────────

/** Renews a claimed job's lease on a non-overlapping timer. A renewal that
 * reports the lease gone aborts `signal` with LeaseLostError so in-flight work
 * stops; a renewal that throws (transient DB error) is retried next tick. */
export function startLeaseHeartbeat(job: Pick<ClaimedJob, "jobId" | "renewLease" | "heartbeatIntervalMs">) {
  const controller = new AbortController();
  let stopped = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const schedule = () => {
    if (!stopped) timer = setTimeout(tick, job.heartbeatIntervalMs);
  };
  const tick = async () => {
    if (stopped) return;
    try {
      if (!(await job.renewLease())) {
        jobLog("warn", "lease lost", { jobId: job.jobId });
        controller.abort(new LeaseLostError(`lease lost for job ${job.jobId}`));
        return;
      }
    } catch (error) {
      jobLog("warn", "lease renewal failed; retrying", { jobId: job.jobId, errorName: errorName(error) });
    }
    schedule();
  };
  schedule();
  return {
    signal: controller.signal,
    stop() {
      stopped = true;
      if (timer) clearTimeout(timer);
    },
  };
}

// ── One job ─────────────────────────────────────────────────────────────────

export type JobOutcome = "completed" | "failed" | "requeued" | "yielded" | "lost";

function errorName(error: unknown) {
  return error instanceof Error ? error.name : "unknown_error";
}

function errorMessage(error: unknown) {
  return error instanceof Error ? error.message : String(error);
}

function transitionOutcome(result: { ok: false } | { ok: true; status: "queued" | "failed" }, queuedAs: JobOutcome): JobOutcome {
  if (!result.ok) return "lost";
  return result.status === "failed" ? "failed" : queuedAs;
}

/** Process one claimed job inside its own budget (bounded by the slice's) and
 * record the outcome. Never throws. */
export async function runClaimedJob(
  handler: Pick<JobQueueHandler, "queue">,
  job: ClaimedJob,
  sliceBudget: ExecutionBudget,
): Promise<JobOutcome> {
  const startedAt = Date.now();
  const heartbeat = startLeaseHeartbeat(job);
  const budget = createExecutionBudget({
    startedAt,
    softMs: Math.max(0, sliceBudget.softDeadlineAt - startedAt),
    hardMs: Math.max(0, sliceBudget.hardDeadlineAt - startedAt),
    parentSignal: AbortSignal.any([sliceBudget.signal, heartbeat.signal]),
  });
  const fields = { queue: handler.queue, jobId: job.jobId, ...job.fields };
  jobLog("info", "job claimed", fields);

  let outcome: JobOutcome;
  try {
    outcome = (await runWithBudget(budget, () => job.process())) ?? "completed";
  } catch (error) {
    outcome = await recordFailure(job, error, budget, heartbeat.signal, fields);
  } finally {
    heartbeat.stop();
    budget.dispose();
  }
  jobLog(outcome === "failed" ? "error" : "info", "job finished", { ...fields, outcome, durationMs: Date.now() - startedAt });
  if (job.followUp) await runFollowUp(job.followUp, sliceBudget, fields);
  return outcome;
}

/** Work a recorded outcome unblocked. The job's lease is released by then,
 * so no heartbeat runs and a failed renewal cannot stop it: only the slice's
 * time bounds it. Never throws. */
async function runFollowUp(followUp: () => Promise<void>, sliceBudget: ExecutionBudget, fields: Record<string, unknown>) {
  const startedAt = Date.now();
  const budget = createExecutionBudget({
    startedAt,
    softMs: Math.max(0, sliceBudget.softDeadlineAt - startedAt),
    hardMs: Math.max(0, sliceBudget.hardDeadlineAt - startedAt),
    parentSignal: sliceBudget.signal,
  });
  try {
    await runWithBudget(budget, followUp);
  } catch (error) {
    jobLog("error", "job follow-up failed", { ...fields, errorName: errorName(error) });
  } finally {
    budget.dispose();
  }
}

async function recordFailure(
  job: ClaimedJob,
  error: unknown,
  budget: ExecutionBudget,
  leaseSignal: AbortSignal,
  fields: Record<string, unknown>,
): Promise<JobOutcome> {
  try {
    // Lease gone: another executor owns the job now. Write nothing.
    if (leaseSignal.aborted || classifyGenerationError(error).category === "lease_lost") return "lost";

    // Also when the slice's deadline passed before its abort timer fired: a
    // call clamped to the budget then fails with its own timeout error.
    const budgetStop = isBudgetExhaustedError(error) || deadlineReached(budget);
    if (budgetStop) {
      if (job.yield) return transitionOutcome(await runWithBudget(budget, () => job.yield!()), "yielded");
      return transitionOutcome(
        await runWithBudget(budget, () => job.fail({ error: "Stopped at the execution time budget.", category: "budget", retryable: true })),
        "requeued",
      );
    }

    const { category, retryable } = classifyGenerationError(error);
    jobLog("warn", "job attempt failed", { ...fields, errorCategory: category, retryable, errorName: errorName(error) });
    return transitionOutcome(
      await runWithBudget(budget, () => job.fail({ error: errorMessage(error), category, retryable })),
      "requeued",
    );
  } catch (transitionError) {
    // The lease expires and the sweep or a later claim recovers the job.
    jobLog("error", "failed to record job outcome", { ...fields, errorName: errorName(transitionError) });
    return "lost";
  }
}

// ── One slice ───────────────────────────────────────────────────────────────

export type SliceSummary = {
  workerId: string;
  claimed: number;
  outcomes: Record<JobOutcome, number>;
  /** idle: nothing claimable was left. budget: stopped with time running out. */
  stoppedBy: "idle" | "budget";
};

export type RunJobSliceOptions = {
  budget: ExecutionBudget;
  /** Queue to try first (the one whose enqueue triggered this invocation). */
  preferredQueue?: JobQueueName;
  workerId?: string;
  handlers?: readonly JobQueueHandler[];
};

function orderHandlers(handlers: readonly JobQueueHandler[], preferred?: JobQueueName) {
  if (!preferred) return [...handlers];
  return [...handlers].sort((a, b) => Number(b.queue === preferred) - Number(a.queue === preferred));
}

export async function runJobSlice(options: RunJobSliceOptions): Promise<SliceSummary> {
  const { budget } = options;
  const workerId = options.workerId ?? newExecutorWorkerId();
  const handlers = orderHandlers(options.handlers ?? JOB_QUEUE_HANDLERS, options.preferredQueue);
  const sliceMs = budget.hardDeadlineAt - budget.startedAt;
  const summary: SliceSummary = {
    workerId,
    claimed: 0,
    outcomes: { completed: 0, failed: 0, requeued: 0, yielded: 0, lost: 0 },
    stoppedBy: "idle",
  };

  return executorContext.run({ workerId }, async () => {
    while (true) {
      if (!budget.canStart()) {
        summary.stoppedBy = "budget";
        break;
      }
      let claimed: { handler: JobQueueHandler; job: ClaimedJob } | undefined;
      let skippedForBudget = false;
      for (const handler of handlers) {
        // A slice shorter than a queue's minimum (tests, tiny budgets) still
        // lets that queue's job start while the slice is fresh (first 10%).
        if (!budget.canStart(Math.min(handler.minBudgetMs, Math.floor(sliceMs * 0.9)))) {
          skippedForBudget = true;
          continue;
        }
        try {
          const job = await handler.claim(workerId);
          if (job) {
            claimed = { handler, job };
            break;
          }
        } catch (error) {
          jobLog("error", "claim failed", { queue: handler.queue, errorName: errorName(error) });
        }
      }
      if (!claimed) {
        summary.stoppedBy = skippedForBudget ? "budget" : "idle";
        break;
      }
      summary.claimed += 1;
      summary.outcomes[await runClaimedJob(claimed.handler, claimed.job, budget)] += 1;
    }
    return summary;
  });
}

// ── Pending work ────────────────────────────────────────────────────────────

/** True when some job is claimable now: queued, or running on an expired lease
 * with attempts left. Mirrors the claim predicates of every queue. */
export async function hasRunnableJobs(): Promise<boolean> {
  const rows = await getDb().execute(sql`
    select (
      exists (select 1 from profile_fact_intake_jobs where status = 'queued' or (status = 'running' and lease_expires_at < now() and attempts < max_attempts))
      or exists (select 1 from learning_progress_jobs where status = 'queued' or (status = 'running' and lease_expires_at < now() and attempts < max_attempts))
      or exists (select 1 from lesson_generation_jobs where status = 'queued' or (status = 'running' and lease_expires_at < now() and attempts < max_attempts))
      or exists (select 1 from material_kg_jobs where status = 'queued' or (status = 'running' and lease_expires_at < now() and attempts < max_attempts))
      or exists (select 1 from extractor_jobs where status = 'queued' or (status = 'running' and lease_expires_at < now() and attempts < max_attempts))
      or exists (select 1 from agent_runtime.runs where status = 'queued' and next_attempt_at <= now())
    ) as runnable
  `);
  const first = (Array.isArray(rows) ? rows[0] : (rows as { rows?: unknown[] }).rows?.[0]) as { runnable?: unknown } | undefined;
  return first?.runnable === true;
}
