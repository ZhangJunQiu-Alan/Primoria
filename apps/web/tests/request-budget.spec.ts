import { describe, expect, it } from "vitest";

import { currentBudget } from "@/lib/runtime/budget";
import {
  invocationBudget,
  parseRequestStart,
  REQUEST_HARD_MS,
  REQUEST_SOFT_MS,
  REQUEST_START_HEADER,
  withRequestBudget,
} from "@/lib/runtime/request-budget";

describe("request budget", () => {
  it("accepts only arrival times a live invocation can have", () => {
    const now = 1_000_000_000;
    expect(parseRequestStart(String(now - 10_000), now)).toBe(now - 10_000);
    expect(parseRequestStart(String(now + 1_000), now)).toBe(now);
    expect(parseRequestStart(String(now + 60_000), now)).toBeUndefined();
    expect(parseRequestStart(String(now - 400_000), now)).toBeUndefined();
    expect(parseRequestStart("soon", now)).toBeUndefined();
    expect(parseRequestStart(null, now)).toBeUndefined();
  });

  it("measures the deadlines from the request's arrival, not from now", () => {
    const now = Date.now();
    const budget = invocationBudget(now - 100_000, now);
    expect(budget.hardDeadlineAt).toBe(now - 100_000 + REQUEST_HARD_MS);
    expect(budget.softDeadlineAt).toBe(now - 100_000 + REQUEST_SOFT_MS);
    budget.dispose();
    const late = invocationBudget(now - 290_000, now);
    expect(late.remainingMs()).toBe(0);
    expect(late.canStart()).toBe(false);
    late.dispose();
  });

  it("runs a handler inside the budget its request's stamp gives", async () => {
    const startedAt = Date.now() - 200_000;
    const handler = withRequestBudget(async (_request: Request) => currentBudget()?.remainingMs());
    const remaining = await handler(new Request("http://localhost/x", { headers: { [REQUEST_START_HEADER]: String(startedAt) } }));
    expect(remaining).toBeGreaterThan(REQUEST_HARD_MS - 200_000 - 1_000);
    expect(remaining).toBeLessThanOrEqual(REQUEST_HARD_MS - 200_000);
    expect(currentBudget()).toBeUndefined();
  });

  it("falls back to a full budget when the request has no stamp", async () => {
    const handler = withRequestBudget(async (_request: Request) => currentBudget()?.remainingMs());
    expect(await handler(new Request("http://localhost/x"))).toBeGreaterThan(REQUEST_HARD_MS - 1_000);
  });
});
