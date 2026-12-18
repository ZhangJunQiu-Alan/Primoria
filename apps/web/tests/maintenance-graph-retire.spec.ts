import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { PgDialect } from "drizzle-orm/pg-core";
import type { SQL } from "drizzle-orm";
import { createExecutionBudget } from "@/lib/runtime/budget";

// The sweep's graph retirement runs under the sweep's budget: it does not
// claim its daily slot without budget, hands each graph the budget check,
// and gives the slot back when its batch did not finish.

const mocks = vi.hoisted(() => ({
  statements: [] as string[],
  retire: vi.fn(),
}));

vi.mock("@/lib/db/client", () => ({
  getDb: () => ({
    execute: async (query: SQL) => {
      const { sql, params } = new PgDialect().sqlToQuery(query);
      const text = `${sql.replace(/\s+/g, " ").trim()} -- ${JSON.stringify(params)}`;
      mocks.statements.push(text);
      return text.startsWith("insert into worker_heartbeats") ? [{ worker_type: "claimed" }] : [];
    },
  }),
}));
vi.mock("@/lib/materials/retire-graphs", () => ({ retireUnteachableMaterialGraphs: mocks.retire }));
vi.mock("@/lib/courses/lesson-generation-jobs", () => ({ failExhaustedLessonGenerationJobs: async () => {} }));
vi.mock("@/lib/courses/learning-progress-jobs", () => ({ failExhaustedLearningProgressJobs: async () => {} }));
vi.mock("@/lib/courses/extractor-jobs", () => ({ failExhaustedExtractorJobs: async () => {}, reconcileMissingExtractorJobs: async () => 0 }));
vi.mock("@/lib/learner-facts/intake-jobs", () => ({ failExhaustedProfileFactIntakeJobs: async () => [] }));
vi.mock("@/lib/materials/lecture-kg-jobs", () => ({ failExhaustedLectureKgJobs: async () => {} }));
vi.mock("@/lib/learner-profile/onboarding-course-readiness", () => ({ buildOnboardingCourseIfReady: async () => {} }));
vi.mock("@/lib/chat-attachments/store", () => ({ pruneChatAttachments: async () => {} }));
vi.mock("@/lib/uploads/parts", () => ({ pruneStaleUploadParts: async () => {} }));
vi.mock("@primoria/agent/runtime/inline", () => ({
  compactFinishedTutorRuns: async () => {},
  pruneTutorRuns: async () => {},
  recoverStaleTutorRuns: async () => 0,
  resolveRunRetentionDays: () => 30,
}));

const { runMaintenance } = await import("@/lib/jobs/maintenance");

const retireSlot = (text: string) => text.includes("maintenance:material-graph-retire");
const claims = () => mocks.statements.filter((text) => text.startsWith("insert into worker_heartbeats") && retireSlot(text));
const releases = () => mocks.statements.filter((text) => text.startsWith("update worker_heartbeats") && retireSlot(text));

describe("sweep upkeep: graph retirement", () => {
  let budget: ReturnType<typeof createExecutionBudget>;
  beforeEach(() => {
    mocks.statements.length = 0;
    mocks.retire.mockReset();
    budget = createExecutionBudget({ softMs: 240_000, hardMs: 270_000 });
  });
  afterEach(() => budget.dispose());

  it("does not claim the slot or start a graph without budget", async () => {
    const spent = createExecutionBudget({ softMs: 240_000, hardMs: 270_000, startedAt: Date.now() - 260_000 });
    const summary = await runMaintenance({ budget: spent, holder: "w1" });
    spent.dispose();
    expect(summary.steps["materialGraphs.retire"]).toBe("skipped");
    expect(mocks.statements.some((text) => text.includes("maintenance:agent-run-prune"))).toBe(true);
    expect(mocks.statements.some(retireSlot)).toBe(false);
    expect(mocks.retire).not.toHaveBeenCalled();
  });

  it("hands each graph the budget check, and keeps the slot when the batch is done", async () => {
    mocks.retire.mockResolvedValue({ retired: 2, done: true });
    const summary = await runMaintenance({ budget, holder: "w1" });
    expect(summary.steps["materialGraphs.retire"]).toBe("ok");
    expect(claims()).toHaveLength(1);
    const [{ canStart, limit }] = mocks.retire.mock.calls[0] as [{ canStart: () => boolean; limit: number }];
    expect(limit).toBeGreaterThan(0);
    expect(canStart()).toBe(true);
    vi.spyOn(budget, "canStart").mockReturnValue(false);
    expect(canStart()).toBe(false);
    expect(releases()).toHaveLength(0);
  });

  it.each([
    ["cut short or full", () => mocks.retire.mockResolvedValue({ retired: 1, done: false }), "ok"],
    ["failed", () => mocks.retire.mockRejectedValue(new Error("boom")), "error"],
  ] as const)("gives the slot back to the next sweep when the batch is %s", async (_label, arrange, outcome) => {
    arrange();
    const summary = await runMaintenance({ budget, holder: "w1" });
    expect(summary.steps["materialGraphs.retire"]).toBe(outcome);
    expect(releases()).toHaveLength(1);
    expect(releases()[0]).toContain("heartbeat_at = 'epoch'");
    expect(releases()[0]).toContain('"w1"');
  });
});
