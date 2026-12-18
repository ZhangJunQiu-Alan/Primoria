import { headers } from "next/headers";
import { after } from "next/server";

import { createExecutionBudget, currentBudget, runWithBudget, type ExecutionBudget } from "./budget";
import { invocationBudget, parseRequestStart, REQUEST_START_HEADER } from "./request-budget";

/** after() work shares the invocation's 300 s limit with the request that
 * scheduled it, so it gets a budget that ends well before the platform kills
 * the function. Model, image and embedding calls clamp their own timeouts to
 * it and fail cleanly instead of being cut off mid-write. */
export const BACKGROUND_TASK_SOFT_MS = 220_000;
export const BACKGROUND_TASK_HARD_MS = 240_000;

type OutsideRequest = "run" | "skip";

// Never outlive the enclosing budget (a job slice, or the request's own):
// it already ends before the function does.
function backgroundBudget(enclosingDeadlineAt: number | undefined) {
  const now = Date.now();
  const hardMs = enclosingDeadlineAt !== undefined
    ? Math.max(0, Math.min(BACKGROUND_TASK_HARD_MS, enclosingDeadlineAt - now))
    : BACKGROUND_TASK_HARD_MS;
  return createExecutionBudget({ startedAt: now, softMs: Math.min(BACKGROUND_TASK_SOFT_MS, hardMs), hardMs });
}

/** The invocation's own deadline when the route did not set a budget: from
 * the arrival time the proxy stamped on the request. */
async function requestDeadline(): Promise<number | undefined> {
  try {
    const startedAt = parseRequestStart((await headers()).get(REQUEST_START_HEADER));
    if (startedAt === undefined) return undefined;
    const budget = invocationBudget(startedAt);
    budget.dispose();
    return budget.hardDeadlineAt;
  } catch {
    return undefined;
  }
}

/** Run best-effort work after the current response, inside a time budget.
 * Errors are logged, never thrown. Outside a request scope (scripts, tests)
 * the task runs detached when `outsideRequest` is "run", else not at all. */
export function runAfterResponse(
  label: string,
  task: () => Promise<unknown>,
  options: { outsideRequest?: OutsideRequest } = {},
): void {
  // Captured now: the task may start in a context that no longer carries it.
  const enclosing = currentBudget();
  const deadline = enclosing ? Promise.resolve(enclosing.hardDeadlineAt) : requestDeadline();
  const run = async () => {
    const budget = backgroundBudget(await deadline);
    try {
      await runWithBudget(budget, task);
    } catch (error) {
      console.error(`[background] ${label} failed`, {
        error: error instanceof Error ? `${error.name}: ${error.message}` : "unknown_error",
      });
    } finally {
      budget.dispose();
    }
  };
  try {
    after(run);
  } catch {
    if ((options.outsideRequest ?? "skip") === "run") void run();
  }
}
