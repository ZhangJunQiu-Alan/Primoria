import { afterEach, describe, expect, it, vi } from "vitest";
import {
  BudgetExhaustedError,
  clampTimeoutToBudget,
  createExecutionBudget,
  currentBudget,
  deriveBudget,
  isBudgetExhaustedError,
  isBudgetStop,
  runWithBudget,
  throwIfBudgetExhausted,
  withBudgetSignal,
} from "@/lib/runtime/budget";

afterEach(() => {
  vi.useRealTimers();
});

describe("execution budget", () => {
  it("rejects inverted deadlines", () => {
    expect(() => createExecutionBudget({ softMs: 10, hardMs: 5 })).toThrow();
  });

  it("allows new work until the soft deadline and while enough time remains", () => {
    let now = 1_000;
    const budget = createExecutionBudget({ softMs: 100, hardMs: 200, now: () => now });
    try {
      expect(budget.canStart()).toBe(true);
      expect(budget.canStart(150)).toBe(true);
      expect(budget.canStart(250)).toBe(false);
      now = 1_099;
      expect(budget.canStart()).toBe(true);
      now = 1_100;
      expect(budget.canStart()).toBe(false);
      expect(budget.remainingMs()).toBe(100);
      now = 1_500;
      expect(budget.remainingMs()).toBe(0);
    } finally {
      budget.dispose();
    }
  });

  it("aborts its signal with BudgetExhaustedError at the hard deadline", async () => {
    vi.useFakeTimers();
    const budget = createExecutionBudget({ softMs: 10, hardMs: 50 });
    expect(budget.signal.aborted).toBe(false);
    await vi.advanceTimersByTimeAsync(50);
    expect(budget.signal.aborted).toBe(true);
    expect(isBudgetExhaustedError(budget.signal.reason)).toBe(true);
    expect(budget.canStart()).toBe(false);
    budget.dispose();
  });

  it("propagates a parent abort without calling it a budget stop", async () => {
    const parent = new AbortController();
    const budget = createExecutionBudget({ softMs: 1_000, hardMs: 2_000, parentSignal: parent.signal });
    parent.abort(new Error("cancelled by user"));
    expect(budget.signal.aborted).toBe(true);
    await runWithBudget(budget, async () => {
      expect(() => throwIfBudgetExhausted()).toThrow("cancelled by user");
      expect(isBudgetStop(new Error("AbortError"))).toBe(false);
    });
    budget.dispose();
  });

  it("is visible through async boundaries only inside runWithBudget", async () => {
    const budget = createExecutionBudget({ softMs: 1_000, hardMs: 2_000 });
    expect(currentBudget()).toBeUndefined();
    await runWithBudget(budget, async () => {
      await new Promise((resolve) => setTimeout(resolve, 1));
      expect(currentBudget()).toBe(budget);
      await Promise.all([1, 2].map(async () => expect(currentBudget()).toBe(budget)));
    });
    expect(currentBudget()).toBeUndefined();
    budget.dispose();
  });

  it("clamps call timeouts to the remaining budget and refuses calls that cannot fit", async () => {
    let now = 0;
    const budget = createExecutionBudget({ softMs: 50_000, hardMs: 60_000, now: () => now });
    await runWithBudget(budget, async () => {
      expect(clampTimeoutToBudget(120_000)).toBe(60_000);
      expect(clampTimeoutToBudget(30_000)).toBe(30_000);
      now = 40_000;
      expect(clampTimeoutToBudget(120_000)).toBe(20_000);
    });
    budget.dispose();
  });

  it("throws BudgetExhaustedError when less than the minimum call time remains", async () => {
    let now = 0;
    const budget = createExecutionBudget({ softMs: 50_000, hardMs: 60_000, now: () => now });
    await runWithBudget(budget, async () => {
      now = 57_000;
      expect(() => clampTimeoutToBudget(120_000)).toThrow(BudgetExhaustedError);
      // A short call that fits entirely is still allowed.
      expect(clampTimeoutToBudget(2_000)).toBe(2_000);
    });
    budget.dispose();
  });

  it("returns timeouts unchanged without an active budget", () => {
    expect(clampTimeoutToBudget(120_000)).toBe(120_000);
    expect(withBudgetSignal()).toBeUndefined();
  });

  it("merges a caller signal with the budget signal", async () => {
    const budget = createExecutionBudget({ softMs: 1_000, hardMs: 2_000 });
    const caller = new AbortController();
    await runWithBudget(budget, async () => {
      const merged = withBudgetSignal(caller.signal)!;
      expect(merged.aborted).toBe(false);
      caller.abort();
      expect(merged.aborted).toBe(true);
      expect(withBudgetSignal()).toBe(budget.signal);
    });
    budget.dispose();
  });

  it("classifies errors raised after the hard deadline as budget stops", async () => {
    vi.useFakeTimers();
    const budget = createExecutionBudget({ softMs: 10, hardMs: 20 });
    await runWithBudget(budget, async () => {
      expect(isBudgetStop(new Error("socket hang up"))).toBe(false);
      await vi.advanceTimersByTimeAsync(20);
      expect(isBudgetStop(new Error("The operation was aborted"))).toBe(true);
      expect(() => throwIfBudgetExhausted()).toThrow(BudgetExhaustedError);
    });
    budget.dispose();
  });

  it("treats a stop past the deadline as a budget stop before the deadline timer fires", async () => {
    let clock = 0;
    const budget = createExecutionBudget({ softMs: 10, hardMs: 20, now: () => clock, startedAt: 0 });
    await runWithBudget(budget, async () => {
      expect(isBudgetStop(new Error("The operation timed out"))).toBe(false);
      // A call timeout clamped to the budget fired; the budget timer has not.
      clock = 20;
      expect(budget.signal.aborted).toBe(false);
      expect(isBudgetStop(new Error("The operation timed out"))).toBe(true);
    });
    budget.dispose();
  });

  it("derives a budget that a group can stop without stopping the parent", async () => {
    const parent = createExecutionBudget({ softMs: 60_000, hardMs: 90_000 });
    const stop = new AbortController();
    const child = deriveBudget(parent, stop.signal);
    expect(child.hardDeadlineAt).toBe(parent.hardDeadlineAt);
    expect(child.softDeadlineAt).toBe(parent.softDeadlineAt);
    stop.abort(new Error("sibling failed"));
    expect(child.signal.aborted).toBe(true);
    expect(parent.signal.aborted).toBe(false);
    await runWithBudget(child, async () => {
      // A deliberate stop is not a budget stop.
      expect(isBudgetStop(new Error("aborted"))).toBe(false);
    });
    child.dispose();
    parent.dispose();
  });

  it("passes the parent's budget stop through a derived budget", async () => {
    vi.useFakeTimers();
    const parent = createExecutionBudget({ softMs: 10, hardMs: 20 });
    const child = deriveBudget(parent, new AbortController().signal);
    await vi.advanceTimersByTimeAsync(20);
    expect(isBudgetExhaustedError(child.signal.reason)).toBe(true);
    await runWithBudget(child, async () => {
      expect(isBudgetStop(new Error("aborted"))).toBe(true);
    });
    child.dispose();
    parent.dispose();
  });
});
