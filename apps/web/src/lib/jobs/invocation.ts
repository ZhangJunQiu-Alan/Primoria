import type { JobQueueName } from "../courses/job-queue-health";
import type { ExecutionBudget } from "../runtime/budget";
import { kickJobRunner } from "./dispatch";
import { hasRunnableJobs, newExecutorWorkerId, runJobSlice } from "./executor";
import { runMaintenance, type MaintenanceSummary } from "./maintenance";
import { jobLog } from "./log";

export type ExecutorInvocationInput = {
  budget: ExecutionBudget;
  reason: string;
  preferredQueue?: JobQueueName;
  /** Run periodic upkeep before claiming jobs (sweeps). */
  maintenance?: boolean;
};

/** Body of one executor invocation, run after the route has answered 202:
 * optional upkeep, one slice, then a hand-over when the slice ran out of time
 * with work left. Never throws. */
export async function runExecutorInvocation(input: ExecutorInvocationInput): Promise<void> {
  const { budget, reason } = input;
  const workerId = newExecutorWorkerId();
  const startedAt = Date.now();
  try {
    let maintenance: MaintenanceSummary | undefined;
    if (input.maintenance) maintenance = await runMaintenance({ budget, holder: workerId });
    const slice = await runJobSlice({ budget, preferredQueue: input.preferredQueue, workerId });
    // Hand over only when this slice did work and stopped for time: an idle
    // slice found nothing claimable, and a slice that claimed nothing must not
    // start another (that could loop forever on unclaimable work).
    let handedOver = false;
    if (slice.claimed > 0 && slice.stoppedBy === "budget" && (await hasRunnableJobs().catch(() => true))) {
      handedOver = await kickJobRunner({ reason: "handover" });
    }
    jobLog("info", "executor invocation finished", {
      workerId,
      reason,
      claimed: slice.claimed,
      outcomes: slice.outcomes,
      stoppedBy: slice.stoppedBy,
      handedOver,
      maintenance: maintenance?.steps,
      durationMs: Date.now() - startedAt,
    });
  } catch (error) {
    jobLog("error", "executor invocation crashed", {
      workerId,
      reason,
      errorName: error instanceof Error ? error.name : "unknown_error",
      durationMs: Date.now() - startedAt,
    });
  } finally {
    budget.dispose();
  }
}
