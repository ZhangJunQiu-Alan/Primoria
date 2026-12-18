import { afterEach, describe, expect, it, vi } from "vitest";
import { runClaimedJob, runJobSlice, startLeaseHeartbeat } from "@/lib/jobs/executor";
import { isInsideExecutor } from "@/lib/jobs/context";
import type { ClaimedJob, JobQueueHandler, TransitionResult } from "@/lib/jobs/handlers";
import { BudgetExhaustedError, createExecutionBudget, currentBudget } from "@/lib/runtime/budget";
import { WriterError } from "@/lib/ai/course-generation/generation-errors";

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

vi.spyOn(console, "log").mockImplementation(() => undefined);

type FakeJobOptions = {
  process?: () => Promise<void>;
  renew?: () => Promise<boolean>;
  yieldable?: boolean;
  failStatus?: "queued" | "failed";
  heartbeatIntervalMs?: number;
};

function fakeJob(id: string, options: FakeJobOptions = {}) {
  const calls = { fail: [] as unknown[], yield: 0, process: 0 };
  const job: ClaimedJob = {
    jobId: id,
    fields: {},
    heartbeatIntervalMs: options.heartbeatIntervalMs ?? 30_000,
    renewLease: options.renew ?? (async () => true),
    async process() {
      calls.process += 1;
      await (options.process?.() ?? Promise.resolve());
    },
    async fail(failure) {
      calls.fail.push(failure);
      return { ok: true, status: options.failStatus ?? "queued" } satisfies TransitionResult;
    },
    ...(options.yieldable
      ? {
          yield: async () => {
            calls.yield += 1;
            return { ok: true, status: "queued" } satisfies TransitionResult;
          },
        }
      : {}),
  };
  return { job, calls };
}

function handlerFrom(queue: JobQueueHandler["queue"], jobs: ClaimedJob[], minBudgetMs = 0): JobQueueHandler & { claims: number } {
  const pending = [...jobs];
  const handler = {
    queue,
    minBudgetMs,
    claims: 0,
    async claim() {
      handler.claims += 1;
      return pending.shift();
    },
  };
  return handler;
}

function budget(softMs = 60_000, hardMs = 90_000) {
  return createExecutionBudget({ softMs, hardMs });
}

describe("runClaimedJob", () => {
  it("runs a job's follow-up once its lease is released: a failed renewal cannot stop it", async () => {
    const slice = budget();
    let renewals = 0;
    let followUpSignal: AbortSignal | undefined;
    let followUpDone = false;
    const { job } = fakeJob("j-follow", {
      heartbeatIntervalMs: 10,
      // Completing the job releases its lease: renewals fail from then on.
      renew: async () => {
        renewals += 1;
        return false;
      },
    });
    job.followUp = async () => {
      followUpSignal = currentBudget()?.signal;
      const renewalsAtStart = renewals;
      await new Promise((resolve) => setTimeout(resolve, 80));
      expect(renewals).toBe(renewalsAtStart);
      followUpDone = true;
    };
    await expect(runClaimedJob({ queue: "profileFactIntake" }, job, slice)).resolves.toBe("completed");
    expect(followUpDone).toBe(true);
    expect(followUpSignal?.aborted).toBe(false);
    slice.dispose();
  });

  it("logs a failing follow-up without changing the job's outcome", async () => {
    const slice = budget();
    const { job } = fakeJob("j-follow-fail");
    job.followUp = async () => {
      throw new Error("course build failed");
    };
    await expect(runClaimedJob({ queue: "profileFactIntake" }, job, slice)).resolves.toBe("completed");
    slice.dispose();
  });

  it("runs the job inside a budget bounded by the slice", async () => {
    const slice = budget();
    let seen: number | undefined;
    const { job } = fakeJob("j1", {
      process: async () => {
        seen = currentBudget()?.hardDeadlineAt;
        expect(isInsideExecutor()).toBe(false);
      },
    });
    await expect(runClaimedJob({ queue: "learningProgress" }, job, slice)).resolves.toBe("completed");
    expect(seen).toBe(slice.hardDeadlineAt);
    slice.dispose();
  });

  it("records a classified failure and reports requeue or failure", async () => {
    const slice = budget();
    const retry = fakeJob("j1", { process: async () => { throw new WriterError("bad json"); } });
    await expect(runClaimedJob({ queue: "lessonGeneration" }, retry.job, slice)).resolves.toBe("requeued");
    expect(retry.calls.fail).toEqual([{ error: "bad json", category: "writer", retryable: true }]);

    const final = fakeJob("j2", { failStatus: "failed", process: async () => { throw new WriterError("bad json"); } });
    await expect(runClaimedJob({ queue: "lessonGeneration" }, final.job, slice)).resolves.toBe("failed");
    slice.dispose();
  });

  it("yields a checkpointing job that ran out of budget instead of failing it", async () => {
    const slice = budget();
    const { job, calls } = fakeJob("j1", { yieldable: true, process: async () => { throw new BudgetExhaustedError(); } });
    await expect(runClaimedJob({ queue: "lessonGeneration" }, job, slice)).resolves.toBe("yielded");
    expect(calls.yield).toBe(1);
    expect(calls.fail).toEqual([]);
    slice.dispose();
  });

  it("requeues a non-checkpointing job that ran out of budget", async () => {
    const slice = budget();
    const { job, calls } = fakeJob("j1", { process: async () => { throw new BudgetExhaustedError(); } });
    await expect(runClaimedJob({ queue: "extractor" }, job, slice)).resolves.toBe("requeued");
    expect(calls.fail).toEqual([{ error: "Stopped at the execution time budget.", category: "budget", retryable: true }]);
    slice.dispose();
  });

  it("treats any error after the hard deadline as a budget stop", async () => {
    vi.useFakeTimers();
    const slice = budget(10, 20);
    const { job, calls } = fakeJob("j1", {
      yieldable: true,
      process: () => new Promise<void>((_, reject) => {
        currentBudget()!.signal.addEventListener("abort", () => reject(new Error("This operation was aborted")));
      }),
    });
    const outcome = runClaimedJob({ queue: "lessonGeneration" }, job, slice);
    await vi.advanceTimersByTimeAsync(25);
    await expect(outcome).resolves.toBe("yielded");
    expect(calls.yield).toBe(1);
    slice.dispose();
  });

  it("yields when a call times out at the deadline before the budget's abort timer fires", async () => {
    let now = 0;
    const slice = createExecutionBudget({ softMs: 100, hardMs: 200, now: () => now });
    const { job, calls } = fakeJob("clock-only", {
      yieldable: true,
      process: async () => {
        // A budget-clamped call (an image request) gives up exactly at the
        // deadline with its own timeout error; no abort has fired yet.
        now = 250;
        throw new DOMException("The operation timed out.", "TimeoutError");
      },
    });
    await expect(runClaimedJob({ queue: "lessonGeneration" }, job, slice)).resolves.toBe("yielded");
    expect(calls.yield).toBe(1);
    expect(calls.fail).toHaveLength(0);
    slice.dispose();
  });

  it("writes nothing after the lease is lost", async () => {
    vi.useFakeTimers();
    const slice = budget();
    const { job, calls } = fakeJob("j1", {
      heartbeatIntervalMs: 1_000,
      renew: async () => false,
      process: () => new Promise<void>((_, reject) => {
        const active = currentBudget()!;
        active.signal.addEventListener("abort", () => reject(active.signal.reason));
      }),
    });
    const outcome = runClaimedJob({ queue: "lessonGeneration" }, job, slice);
    await vi.advanceTimersByTimeAsync(1_000);
    await expect(outcome).resolves.toBe("lost");
    expect(calls.fail).toEqual([]);
    expect(calls.yield).toBe(0);
    slice.dispose();
  });

  it("reports lost when recording the outcome itself fails", async () => {
    const slice = budget();
    const { job } = fakeJob("j1", { process: async () => { throw new WriterError("x"); } });
    job.fail = async () => { throw new Error("db down"); };
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    await expect(runClaimedJob({ queue: "lessonGeneration" }, job, slice)).resolves.toBe("lost");
    slice.dispose();
  });
});

describe("startLeaseHeartbeat", () => {
  it("renews on a timer, survives transient errors, and stops", async () => {
    vi.useFakeTimers();
    vi.spyOn(console, "warn").mockImplementation(() => undefined);
    let renewals = 0;
    const heartbeat = startLeaseHeartbeat({
      jobId: "j1",
      heartbeatIntervalMs: 100,
      renewLease: async () => {
        renewals += 1;
        if (renewals === 2) throw new Error("blip");
        return true;
      },
    });
    await vi.advanceTimersByTimeAsync(350);
    expect(renewals).toBe(3);
    expect(heartbeat.signal.aborted).toBe(false);
    heartbeat.stop();
    await vi.advanceTimersByTimeAsync(1_000);
    expect(renewals).toBe(3);
  });
});

describe("runJobSlice", () => {
  it("claims across queues until idle, preferred queue first", async () => {
    const slice = budget();
    const a = fakeJob("a1");
    const b = fakeJob("b1");
    const c = fakeJob("b2");
    const progress = handlerFrom("learningProgress", [a.job]);
    const lessons = handlerFrom("lessonGeneration", [b.job, c.job]);
    const order: string[] = [];
    for (const { job } of [a, b, c]) {
      const original = job.process;
      job.process = async () => {
        expect(isInsideExecutor()).toBe(true);
        order.push(job.jobId);
        await original();
      };
    }
    const summary = await runJobSlice({ budget: slice, handlers: [progress, lessons], preferredQueue: "lessonGeneration", workerId: "w" });
    expect(order).toEqual(["b1", "b2", "a1"]);
    expect(summary).toMatchObject({ claimed: 3, stoppedBy: "idle", outcomes: { completed: 3 } });
    slice.dispose();
  });

  it("stops claiming at the soft deadline", async () => {
    let now = 0;
    const slice = createExecutionBudget({ softMs: 100, hardMs: 200, now: () => now });
    const first = fakeJob("j1", { process: async () => { now = 150; } });
    const second = fakeJob("j2");
    const handler = handlerFrom("extractor", [first.job, second.job]);
    const summary = await runJobSlice({ budget: slice, handlers: [handler], workerId: "w" });
    expect(summary).toMatchObject({ claimed: 1, stoppedBy: "budget" });
    expect(second.calls.process).toBe(0);
    slice.dispose();
  });

  it("skips queues whose minimum budget no longer fits but keeps others", async () => {
    let now = 0;
    const slice = createExecutionBudget({ softMs: 250_000, hardMs: 270_000, now: () => now });
    const intake = fakeJob("intake", { process: async () => { now = 100_000; } });
    const intake2 = fakeJob("intake2");
    const progress = fakeJob("progress");
    const intakeHandler = handlerFrom("profileFactIntake", [intake.job, intake2.job], 230_000);
    const progressHandler = handlerFrom("learningProgress", [progress.job], 30_000);
    const summary = await runJobSlice({ budget: slice, handlers: [intakeHandler, progressHandler], workerId: "w" });
    expect(intake2.calls.process).toBe(0);
    expect(progress.calls.process).toBe(1);
    expect(summary).toMatchObject({ claimed: 2, stoppedBy: "budget" });
    slice.dispose();
  });

  it("records a budget stop under the job budget, so follow-up work can see it", async () => {
    const slice = budget();
    let budgetInFail: unknown = "unset";
    const job = fakeJob("budget-stop", { process: async () => { throw new BudgetExhaustedError(); } });
    const originalFail = job.job.fail;
    job.job.fail = async (failure) => {
      budgetInFail = currentBudget();
      return originalFail(failure);
    };
    await expect(runClaimedJob({ queue: "profileFactIntake" } as JobQueueHandler, job.job, slice)).resolves.toBe("requeued");
    expect(budgetInFail).toBeTruthy();
    expect(job.calls.fail).toEqual([expect.objectContaining({ category: "budget", retryable: true })]);
    slice.dispose();
  });

  it("uses the outcome a self-recording job reports", async () => {
    const slice = budget();
    const job = fakeJob("tutor");
    job.job.process = async () => "failed";
    await expect(runClaimedJob({ queue: "agentRun" } as JobQueueHandler, job.job, slice)).resolves.toBe("failed");
    slice.dispose();
  });

  it("lets a fresh slice shorter than a queue minimum still start that queue", async () => {
    let now = 0;
    const slice = createExecutionBudget({ softMs: 120_000, hardMs: 120_000, now: () => now });
    // Time passes before the first claim: the queue must still be claimable.
    now = 5_000;
    const intake = fakeJob("intake", { process: async () => { now = 30_000; } });
    const intake2 = fakeJob("intake2");
    const summary = await runJobSlice({ budget: slice, handlers: [handlerFrom("profileFactIntake", [intake.job, intake2.job], 230_000)], workerId: "w" });
    expect(intake.calls.process).toBe(1);
    // Past the fresh window, the next job of that queue waits for a new slice.
    expect(intake2.calls.process).toBe(0);
    expect(summary).toMatchObject({ claimed: 1, stoppedBy: "budget" });
    slice.dispose();
  });

  it("continues past a queue whose claim query fails", async () => {
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    const slice = budget();
    const broken: JobQueueHandler = { queue: "lectureKg", minBudgetMs: 0, claim: async () => { throw new Error("db"); } };
    const ok = fakeJob("ok");
    const summary = await runJobSlice({ budget: slice, handlers: [broken, handlerFrom("extractor", [ok.job])], workerId: "w" });
    expect(summary).toMatchObject({ claimed: 1, stoppedBy: "idle" });
    slice.dispose();
  });
});
