import { AsyncLocalStorage } from "node:async_hooks";

// Execution budgets for work that runs inside a time-limited serverless
// invocation (Vercel functions stop hard at maxDuration). A budget has two
// deadlines:
//   - soft: stop claiming or starting new units of work;
//   - hard: abort in-flight work so the invocation can record progress and exit
//     cleanly before the platform kills it.
// The active budget travels through AsyncLocalStorage, so model/network helpers
// deep in the call stack clamp their own timeouts without every signature
// threading a deadline parameter.

export const BUDGET_EXHAUSTED_CODE = "budget_exhausted";

/** Thrown when work stops because the invocation's time budget ran out. It is a
 * yield, not a failure: callers persist progress and continue in a later slice. */
export class BudgetExhaustedError extends Error {
  readonly code = BUDGET_EXHAUSTED_CODE;

  constructor(message = "Execution budget exhausted") {
    super(message);
    this.name = "BudgetExhaustedError";
  }
}

export function isBudgetExhaustedError(error: unknown): error is BudgetExhaustedError {
  return error instanceof BudgetExhaustedError
    || (typeof error === "object" && error !== null && (error as { code?: unknown }).code === BUDGET_EXHAUSTED_CODE);
}

export type ExecutionBudget = {
  readonly startedAt: number;
  readonly softDeadlineAt: number;
  readonly hardDeadlineAt: number;
  /** Aborts at the hard deadline, or as soon as the parent signal aborts. */
  readonly signal: AbortSignal;
  /** Milliseconds until the hard deadline (never negative). */
  remainingMs(): number;
  /** True while new work may start: before the soft deadline and, when
   * `expectedMs` is given, with at least that much time before the hard one. */
  canStart(expectedMs?: number): boolean;
  /** Clears the hard-deadline timer. Safe to call more than once. */
  dispose(): void;
};

export type CreateExecutionBudgetOptions = {
  /** Milliseconds from now until the soft deadline. */
  softMs: number;
  /** Milliseconds from now until the hard deadline; must be >= softMs. */
  hardMs: number;
  parentSignal?: AbortSignal;
  now?: () => number;
  /** Measure both deadlines from this instant instead of now(), so a child
   * budget derived from a parent's deadlines cannot overshoot them. */
  startedAt?: number;
};

export function createExecutionBudget(options: CreateExecutionBudgetOptions): ExecutionBudget {
  const now = options.now ?? Date.now;
  if (!(options.softMs >= 0) || !(options.hardMs >= options.softMs)) {
    throw new Error("Execution budget requires 0 <= softMs <= hardMs");
  }
  const startedAt = options.startedAt ?? now();
  const softDeadlineAt = startedAt + options.softMs;
  const hardDeadlineAt = startedAt + options.hardMs;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(new BudgetExhaustedError()), Math.max(0, hardDeadlineAt - now()));
  timer.unref?.();
  const onParentAbort = () => controller.abort(options.parentSignal?.reason ?? new DOMException("Aborted", "AbortError"));
  if (options.parentSignal?.aborted) onParentAbort();
  else options.parentSignal?.addEventListener("abort", onParentAbort, { once: true });

  return {
    startedAt,
    softDeadlineAt,
    hardDeadlineAt,
    signal: controller.signal,
    remainingMs() {
      return Math.max(0, hardDeadlineAt - now());
    },
    canStart(expectedMs = 0) {
      if (controller.signal.aborted) return false;
      const current = now();
      return current < softDeadlineAt && hardDeadlineAt - current >= expectedMs;
    },
    dispose() {
      clearTimeout(timer);
      options.parentSignal?.removeEventListener("abort", onParentAbort);
    },
  };
}

const storage = new AsyncLocalStorage<ExecutionBudget>();

export function runWithBudget<T>(budget: ExecutionBudget, fn: () => Promise<T>): Promise<T> {
  return storage.run(budget, fn);
}

export function currentBudget(): ExecutionBudget | undefined {
  return storage.getStore();
}

/** Below this many milliseconds a new external call is not worth starting. */
export const MIN_CALL_BUDGET_MS = 5_000;

/** Clamp a per-call timeout to the active budget. Throws BudgetExhaustedError
 * when the remaining budget cannot fit a meaningful call. Without an active
 * budget the timeout is returned unchanged. */
export function clampTimeoutToBudget(timeoutMs: number, { minMs = MIN_CALL_BUDGET_MS }: { minMs?: number } = {}): number {
  const budget = currentBudget();
  if (!budget) return timeoutMs;
  throwIfBudgetExhausted();
  const remaining = budget.remainingMs();
  if (remaining < Math.min(minMs, timeoutMs)) throw new BudgetExhaustedError();
  return Math.min(timeoutMs, remaining);
}

/** A request signal that ends after `timeoutMs` or at the active budget's
 * hard deadline, whichever comes first. Throws BudgetExhaustedError when
 * less than `minMs` is left. */
export function budgetedTimeoutSignal(timeoutMs: number, { minMs = 1_000 }: { minMs?: number } = {}): AbortSignal {
  return withBudgetSignal(AbortSignal.timeout(clampTimeoutToBudget(timeoutMs, { minMs })))!;
}

/** Combine an optional caller signal with the active budget's signal. */
export function withBudgetSignal(signal?: AbortSignal): AbortSignal | undefined {
  const budget = currentBudget();
  if (!budget) return signal;
  return signal ? AbortSignal.any([signal, budget.signal]) : budget.signal;
}

/** Throw when the active budget was aborted: BudgetExhaustedError after the
 * hard deadline, or the parent's abort reason (e.g. a cancellation). */
export function throwIfBudgetExhausted(): void {
  const budget = currentBudget();
  if (!budget?.signal.aborted) return;
  const reason = budget.signal.reason;
  throw reason instanceof Error ? reason : new BudgetExhaustedError();
}

/** The hard deadline has passed: the budget aborted for lack of time, or the
 * clock is past the deadline even if the deadline timer has not fired yet (a
 * call timeout clamped to the budget can fire first). */
/** The budget ended: aborted for time, or its deadline is past even though
 * the abort timer has not fired yet (a clamped call can time out first). */
export function deadlineReached(budget: ExecutionBudget | undefined) {
  if (!budget) return false;
  if (budget.signal.aborted) return isBudgetExhaustedError(budget.signal.reason);
  return budget.remainingMs() === 0;
}

/** A budget with the same deadlines as `parent` that also aborts when `stop`
 * does: lets a group of parallel calls be stopped together without touching
 * the parent. The parent's own abort reason is passed through. */
export function deriveBudget(parent: ExecutionBudget, stop: AbortSignal): ExecutionBudget {
  return createExecutionBudget({
    startedAt: parent.startedAt,
    softMs: parent.softDeadlineAt - parent.startedAt,
    hardMs: parent.hardDeadlineAt - parent.startedAt,
    parentSignal: AbortSignal.any([parent.signal, stop]),
  });
}

/** True when an error was caused by the active budget running out: either a
 * BudgetExhaustedError, or any abort/timeout raised once the hard deadline has
 * passed. A parent abort (cancellation) is not a budget stop. */
export function isBudgetStop(error: unknown): boolean {
  if (isBudgetExhaustedError(error)) return true;
  return deadlineReached(currentBudget());
}
