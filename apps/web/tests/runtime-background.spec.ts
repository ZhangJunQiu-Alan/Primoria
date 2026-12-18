import { afterEach, describe, expect, it, vi } from "vitest";

const afterState = vi.hoisted(() => ({
  inRequest: false,
  queued: [] as Array<() => unknown>,
  requestStart: undefined as number | undefined,
}));

vi.mock("next/headers", () => ({
  async headers() {
    if (!afterState.inRequest) throw new Error("`headers` was called outside a request scope.");
    return new Headers(afterState.requestStart ? { "x-primoria-request-start": String(afterState.requestStart) } : {});
  },
}));

vi.mock("next/server", () => ({
  after(task: () => unknown) {
    if (!afterState.inRequest) throw new Error("`after` was called outside a request scope.");
    afterState.queued.push(task);
  },
}));

import { BACKGROUND_TASK_HARD_MS, runAfterResponse } from "../src/lib/runtime/background";
import { createExecutionBudget, currentBudget, runWithBudget } from "../src/lib/runtime/budget";

afterEach(() => {
  afterState.inRequest = false;
  afterState.queued = [];
  afterState.requestStart = undefined;
  vi.restoreAllMocks();
});

async function drainAfter() {
  const tasks = afterState.queued.splice(0);
  await Promise.all(tasks.map((task) => task()));
}

describe("runAfterResponse", () => {
  it("defers the task to after() and runs it inside a fresh budget", async () => {
    afterState.inRequest = true;
    let seen: number | undefined;
    runAfterResponse("test", async () => {
      seen = currentBudget()?.remainingMs();
    });
    expect(seen).toBeUndefined();
    await drainAfter();
    expect(seen).toBeGreaterThan(BACKGROUND_TASK_HARD_MS - 1_000);
    expect(seen).toBeLessThanOrEqual(BACKGROUND_TASK_HARD_MS);
  });

  it("never outlives an enclosing job budget", async () => {
    afterState.inRequest = true;
    const enclosing = createExecutionBudget({ softMs: 10_000, hardMs: 20_000 });
    let seen: number | undefined;
    await runWithBudget(enclosing, async () => {
      runAfterResponse("test", async () => {
        seen = currentBudget()?.remainingMs();
      });
    });
    await drainAfter();
    enclosing.dispose();
    expect(seen).toBeGreaterThan(15_000);
    expect(seen).toBeLessThanOrEqual(20_000);
  });

  it("ends with the invocation when the request already used most of it", async () => {
    afterState.inRequest = true;
    afterState.requestStart = Date.now() - 200_000;
    let seen: number | undefined;
    runAfterResponse("late", async () => {
      seen = currentBudget()?.remainingMs();
    });
    await drainAfter();
    // 285 s from arrival, of which 200 s are gone.
    expect(seen).toBeGreaterThan(80_000);
    expect(seen).toBeLessThanOrEqual(85_000);
  });

  it("logs failures instead of throwing", async () => {
    afterState.inRequest = true;
    const error = vi.spyOn(console, "error").mockImplementation(() => undefined);
    runAfterResponse("boom", async () => {
      throw new Error("provider down");
    });
    await expect(drainAfter()).resolves.toBeUndefined();
    expect(error).toHaveBeenCalledWith("[background] boom failed", { error: "Error: provider down" });
  });

  it("skips outside a request scope unless asked to run detached", async () => {
    const skipped = vi.fn(async () => undefined);
    runAfterResponse("skip", skipped);
    const detached = vi.fn(async () => undefined);
    runAfterResponse("run", detached, { outsideRequest: "run" });
    await new Promise((resolve) => setImmediate(resolve));
    expect(skipped).not.toHaveBeenCalled();
    expect(detached).toHaveBeenCalledTimes(1);
  });
});
