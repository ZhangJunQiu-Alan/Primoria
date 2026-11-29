import { describe, expect, it, vi } from "vitest";
import { cacheReadinessCheck } from "@primoria/contracts/readiness-cache";
import { readinessHttpStatus } from "../src/lib/health/readiness";
import type { KnowledgeGraphHealth } from "../src/lib/knowledge-graph/health";
import type { JobQueueHealth } from "../src/lib/courses/job-queue-health";

const healthy: KnowledgeGraphHealth = {
  status: "ok",
  database: "ok",
  kg: { schema: "ok", embeddings: "ok", modelVersion: "test" },
};
const jobs: JobQueueHealth = {
  status: "ok",
  stallThresholdSeconds: 600,
  workerStaleThresholdSeconds: 30,
  queues: {},
  workers: {},
  warnings: [],
};

describe("readiness HTTP contract", () => {
  it("returns 200 only when KG, queues, workers and Agent are ready", () => {
    expect(readinessHttpStatus(healthy, jobs, { status: "ok" })).toBe(200);
  });

  it.each(["unknown", "stalled"] as const)("returns 503 for %s queue health", (status) => {
    expect(readinessHttpStatus(healthy, { ...jobs, status }, { status: "ok" })).toBe(503);
  });

  it("returns 503 when Agent or database is unavailable", () => {
    expect(readinessHttpStatus(healthy, jobs, { status: "unavailable" })).toBe(503);
    expect(readinessHttpStatus({ ...healthy, status: "unhealthy", database: "unavailable" }, jobs, { status: "ok" })).toBe(503);
  });

  it("shares concurrent checks and refreshes failure results sooner", async () => {
    vi.useFakeTimers();
    try {
      const check = vi.fn<() => Promise<boolean>>()
        .mockResolvedValueOnce(true)
        .mockResolvedValueOnce(false)
        .mockResolvedValue(true);
      const probe = cacheReadinessCheck(check, (healthy) => healthy, 30_000);
      expect(await Promise.all([probe(), probe()])).toEqual([true, true]);
      vi.advanceTimersByTime(29_999);
      expect(await probe()).toBe(true);
      expect(check).toHaveBeenCalledTimes(1);
      vi.advanceTimersByTime(1);
      expect(await probe()).toBe(false);
      vi.advanceTimersByTime(4_999);
      expect(await probe()).toBe(false);
      expect(check).toHaveBeenCalledTimes(2);
      vi.advanceTimersByTime(1);
      expect(await probe()).toBe(true);
      expect(check).toHaveBeenCalledTimes(3);
    } finally {
      vi.useRealTimers();
    }
  });
});
