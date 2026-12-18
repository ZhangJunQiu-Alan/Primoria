import { createExecutionBudget, runWithBudget, type ExecutionBudget } from "./budget";
import { REQUEST_START_HEADER } from "./request-start";

export { REQUEST_START_HEADER };

// A Vercel function invocation ends 300 s after its request arrived, whatever
// the handler or its after() work is doing. The proxy stamps the arrival time
// on every request, so work deep in a route (model calls, after() tasks) can
// clamp to the time actually left instead of assuming a fresh 300 s.

const FUNCTION_LIMIT_MS = 300_000;
/** New work starts only before this point of the invocation. */
export const REQUEST_SOFT_MS = 270_000;
/** Everything stops here, leaving time to answer or record the outcome. */
export const REQUEST_HARD_MS = 285_000;

/** The stamped arrival time, if it is plausible for a live invocation. */
export function parseRequestStart(value: string | null | undefined, now = Date.now()): number | undefined {
  if (!value) return undefined;
  const startedAt = Number(value);
  if (!Number.isFinite(startedAt) || startedAt < now - FUNCTION_LIMIT_MS || startedAt > now + 5_000) return undefined;
  return Math.min(startedAt, now);
}

/** A budget for an invocation that started at `startedAt`. */
export function invocationBudget(startedAt: number, now = Date.now()): ExecutionBudget {
  const hardMs = Math.max(0, startedAt + REQUEST_HARD_MS - now);
  const softMs = Math.min(hardMs, Math.max(0, startedAt + REQUEST_SOFT_MS - now));
  return createExecutionBudget({ startedAt: now, softMs, hardMs });
}

/** Run a route handler inside its invocation's budget: model and media calls
 * clamp their timeouts to it, and after() work it schedules ends with it. */
export function withRequestBudget<A extends [Request, ...unknown[]], R>(handler: (...args: A) => Promise<R>) {
  return async (...args: A): Promise<R> => {
    const startedAt = parseRequestStart(args[0]?.headers?.get(REQUEST_START_HEADER)) ?? Date.now();
    const budget = invocationBudget(startedAt);
    try {
      return await runWithBudget(budget, () => handler(...args));
    } finally {
      budget.dispose();
    }
  };
}
