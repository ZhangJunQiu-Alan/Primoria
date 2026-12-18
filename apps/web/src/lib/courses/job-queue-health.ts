import type { HealthQuery } from "@/lib/knowledge-graph/health";

/** Job tables share the status contract: queued | running | completed | failed
 * (tutor runs add cancelled). */
const JOB_QUEUE_TABLES = {
  lessonGeneration: "public.lesson_generation_jobs",
  learningProgress: "public.learning_progress_jobs",
  extractor: "public.extractor_jobs",
  profileFactIntake: "public.profile_fact_intake_jobs",
  lectureKg: "public.material_kg_jobs",
  agentRun: "agent_runtime.runs",
} as const;

export type JobQueueName = keyof typeof JOB_QUEUE_TABLES;

export type JobQueueCounts = {
  queued: number;
  running: number;
  failed: number;
  /** Age of the oldest job still in `queued`, from its last status write. */
  oldestQueuedSeconds: number | null;
  oldestRunningSeconds: number | null;
  latestJobHeartbeatSeconds: number | null;
  /** Running jobs whose lease expired longer ago than the recovery grace. */
  expiredLeases: number;
};

export type JobQueueHealth = {
  /** `stalled` = a queued job waited past the threshold, or a dead executor's
   * lease was not recovered within the grace period — the safety-net cron is
   * not running. `unknown` = tables missing or unreadable. */
  status: "ok" | "stalled" | "unknown";
  stallThresholdSeconds: number;
  queues: Partial<Record<JobQueueName, JobQueueCounts>>;
  warnings: string[];
};

export const DEFAULT_QUEUE_STALL_SECONDS = 600;
/** An expired lease is normally reclaimed by the next cron tick (1 min). */
export const EXPIRED_LEASE_GRACE_SECONDS = 300;

export function getQueueStallThresholdSeconds(): number {
  const configured = Number(process.env.PRIMORIA_HEALTH_QUEUE_STALL_SECONDS ?? "");
  if (Number.isFinite(configured) && configured > 0) return Math.floor(configured);
  return DEFAULT_QUEUE_STALL_SECONDS;
}

export function summarizeJobQueues(
  queues: Partial<Record<JobQueueName, JobQueueCounts>>,
  stallThresholdSeconds: number,
): JobQueueHealth {
  const stalledQueue = Object.values(queues).some((queue) =>
    (queue.oldestQueuedSeconds !== null && queue.oldestQueuedSeconds > stallThresholdSeconds)
    || queue.expiredLeases > 0,
  );
  const warnings = Object.entries(queues)
    .filter(([, queue]) => queue.failed > 0)
    .map(([name, queue]) => `${name}:failed=${queue.failed}`);
  return {
    status: stalledQueue ? "stalled" : "ok",
    stallThresholdSeconds,
    queues,
    warnings,
  };
}

function toCount(value: unknown): number {
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : 0;
}

export async function checkJobQueueHealth(
  query: HealthQuery,
  stallThresholdSeconds = getQueueStallThresholdSeconds(),
): Promise<JobQueueHealth> {
  try {
    const queues: Partial<Record<JobQueueName, JobQueueCounts>> = {};
    for (const [name, table] of Object.entries(JOB_QUEUE_TABLES) as Array<[JobQueueName, string]>) {
      const result = await query(
        `select
           count(*) filter (where status = 'queued')::int as queued,
           count(*) filter (where status = 'running')::int as running,
           count(*) filter (where status = 'failed')::int as failed,
           floor(extract(epoch from now() - min(updated_at) filter (where status = 'queued')))::int as oldest_queued_seconds,
           floor(extract(epoch from now() - min(started_at) filter (where status = 'running')))::int as oldest_running_seconds,
           floor(extract(epoch from now() - max(heartbeat_at) filter (where status = 'running')))::int as latest_job_heartbeat_seconds,
           count(*) filter (where status = 'running' and lease_expires_at < now() - interval '${EXPIRED_LEASE_GRACE_SECONDS} seconds')::int as expired_leases
         from ${table}`,
      );
      const row = result.rows[0] ?? {};
      queues[name] = {
        queued: toCount(row.queued),
        running: toCount(row.running),
        failed: toCount(row.failed),
        oldestQueuedSeconds: row.oldest_queued_seconds == null ? null : toCount(row.oldest_queued_seconds),
        oldestRunningSeconds: row.oldest_running_seconds == null ? null : toCount(row.oldest_running_seconds),
        latestJobHeartbeatSeconds: row.latest_job_heartbeat_seconds == null ? null : toCount(row.latest_job_heartbeat_seconds),
        expiredLeases: toCount(row.expired_leases),
      };
    }
    return summarizeJobQueues(queues, stallThresholdSeconds);
  } catch {
    // Missing job tables (pre-migration) or a read error: report unknown
    // rather than failing the whole health endpoint.
    return { status: "unknown", stallThresholdSeconds, queues: {}, warnings: [] };
  }
}
