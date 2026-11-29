import { afterEach, describe, expect, it, vi } from "vitest";
import { createIdleBackoff, getIdlePollIntervals } from "@primoria/contracts/idle-backoff";
import { startWorkerHeartbeat } from "../src/lib/courses/worker-health";

const { writeFile, values, upsert } = vi.hoisted(() => {
  const upsert = vi.fn().mockResolvedValue(undefined);
  return {
    writeFile: vi.fn().mockResolvedValue(undefined),
    values: vi.fn(() => ({ onConflictDoUpdate: upsert })),
    upsert,
  };
});

vi.mock("node:fs/promises", () => ({ writeFile }));
vi.mock("../src/lib/db/client", () => ({ getDb: () => ({ insert: () => ({ values }) }) }));

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.clearAllMocks();
});

describe("idle polling", () => {
  it("safely parses intervals and keeps the maximum at least as large as the base", () => {
    expect(getIdlePollIntervals("250", "18000", 2_500)).toEqual({ baseMs: 250, maxMs: 18_000 });
    expect(getIdlePollIntervals("40000", "30000", 2_500)).toEqual({ baseMs: 40_000, maxMs: 40_000 });
    expect(getIdlePollIntervals("0", "Infinity", 2_500)).toEqual({ baseMs: 2_500, maxMs: 30_000 });
    expect(getIdlePollIntervals("1.5", "2147483648", 250)).toEqual({ baseMs: 250, maxMs: 30_000 });
  });

  it("doubles after misses with bounded jitter, caps, resets, and clears an aborted sleep", async () => {
    vi.useFakeTimers();
    const random = vi.spyOn(Math, "random").mockReturnValue(0.5);
    const backoff = createIdleBackoff({ baseMs: 2_500, maxMs: 30_000 });
    const controller = new AbortController();
    async function expectDelay(ms: number) {
      const finished = vi.fn();
      const pending = backoff.wait(controller.signal).then(finished);
      await vi.advanceTimersByTimeAsync(ms - 1);
      expect(finished).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(1);
      await pending;
      expect(finished).toHaveBeenCalledOnce();
    }

    for (const ms of [2_500, 5_000, 10_000, 20_000]) await expectDelay(ms);
    random.mockReturnValue(1);
    await expectDelay(30_000);
    random.mockReturnValue(0);
    await expectDelay(28_500);
    backoff.reset();
    await expectDelay(2_500);
    const pending = backoff.wait(controller.signal);
    controller.abort();
    await pending;
    expect(vi.getTimerCount()).toBe(0);
  });

  it("refreshes readiness during capped idle sleep and batches every Extractor queue", async () => {
    vi.useFakeTimers();
    const controller = new AbortController();
    const onError = vi.fn();
    const stop = startWorkerHeartbeat(["extractor", "profileFactIntake", "lectureKg"], "worker", onError);
    const sleeping = createIdleBackoff({ baseMs: 30_000, maxMs: 30_000 }).wait(controller.signal);
    try {
      await vi.advanceTimersByTimeAsync(29_000);
      expect(upsert).toHaveBeenCalledTimes(3);
      expect(writeFile).toHaveBeenCalledTimes(3);
      expect(values.mock.calls).toEqual(Array.from({ length: 3 }, () => [
        ["extractor", "profileFactIntake", "lectureKg"].map((workerType) => expect.objectContaining({ workerType, workerId: "worker" })),
      ]));
      upsert.mockRejectedValueOnce(new Error("database unavailable"));
      await vi.advanceTimersByTimeAsync(1_000);
      await sleeping;
      expect(onError).toHaveBeenCalledOnce();
      expect(writeFile).toHaveBeenCalledTimes(3);
    } finally {
      controller.abort();
      await stop();
    }
    await vi.advanceTimersByTimeAsync(30_000);
    expect(upsert).toHaveBeenCalledTimes(4);
  });
});
