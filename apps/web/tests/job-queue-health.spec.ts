import { describe, expect, it } from "vitest";

import { checkJobQueueHealth, summarizeJobQueues } from "../src/lib/courses/job-queue-health";

const queue = (overrides: Partial<Parameters<typeof summarizeJobQueues>[0]["lessonGeneration"]> = {}) => ({
  queued: 0,
  running: 0,
  failed: 0,
  oldestQueuedSeconds: null,
  oldestRunningSeconds: null,
  latestJobHeartbeatSeconds: null,
  expiredLeases: 0,
  ...overrides,
});

describe("job queue health", () => {
  it("reports ok when no queued job exceeds the stall threshold", () => {
    const health = summarizeJobQueues(
      {
        lessonGeneration: queue({ queued: 3, running: 1, oldestQueuedSeconds: 120 }),
        extractor: queue({ failed: 2 }),
      },
      600,
    );
    expect(health.status).toBe("ok");
  });

  it("reports stalled when one queue's oldest job waits past the threshold", () => {
    const health = summarizeJobQueues(
      {
        lessonGeneration: queue({ queued: 1, oldestQueuedSeconds: 601 }),
      },
      600,
    );
    expect(health.status).toBe("stalled");
  });

  it("aggregates counts from all job tables, tutor runs included", async () => {
    const queried: string[] = [];
    const health = await checkJobQueueHealth(async (text) => {
      queried.push(text);
      return { rows: [{ queued: "2", running: "1", failed: "0", oldest_queued_seconds: "42", oldest_running_seconds: "12", latest_job_heartbeat_seconds: "3", expired_leases: "0" }] };
    }, 600);

    expect(queried).toHaveLength(6);
    expect(queried.join(" ")).not.toContain("worker_heartbeats");
    expect(queried.join(" ")).toContain("lesson_generation_jobs");
    expect(queried.join(" ")).toContain("learning_progress_jobs");
    expect(queried.join(" ")).toContain("extractor_jobs");
    expect(queried.join(" ")).toContain("profile_fact_intake_jobs");
    expect(queried.join(" ")).toContain("material_kg_jobs");
    expect(queried.join(" ")).toContain("agent_runtime.runs");
    expect(health.status).toBe("ok");
    expect(health.queues.lessonGeneration).toEqual({
      queued: 2,
      running: 1,
      failed: 0,
      oldestQueuedSeconds: 42,
      oldestRunningSeconds: 12,
      latestJobHeartbeatSeconds: 3,
      expiredLeases: 0,
    });
  });

  it("returns unknown instead of throwing when job tables are missing", async () => {
    const health = await checkJobQueueHealth(async () => {
      throw Object.assign(new Error('relation "public.lesson_generation_jobs" does not exist'), { code: "42P01" });
    }, 600);
    expect(health).toMatchObject({ status: "unknown", stallThresholdSeconds: 600, queues: {} });
  });

  it("does not require long-running worker heartbeats", () => {
    expect(summarizeJobQueues({ lessonGeneration: queue({ running: 1, oldestRunningSeconds: 5_000 }) }, 600).status).toBe("ok");
  });

  it("reports stalled when an expired lease was not recovered", () => {
    expect(summarizeJobQueues({ extractor: queue({ running: 1, expiredLeases: 1 }) }, 600).status).toBe("stalled");
  });

  it("counts only leases expired beyond the recovery grace", async () => {
    const queried: string[] = [];
    await checkJobQueueHealth(async (text) => {
      queried.push(text);
      return { rows: [{}] };
    }, 600);
    expect(queried[0]).toContain("lease_expires_at < now() - interval '300 seconds'");
  });

  it("reports failed backlog as a warning without failing readiness", () => {
    const health = summarizeJobQueues({ extractor: queue({ failed: 2 }) }, 600);
    expect(health.status).toBe("ok");
    expect(health.warnings).toEqual(["extractor:failed=2"]);
  });
});
