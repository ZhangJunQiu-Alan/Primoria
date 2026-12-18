import { afterEach, describe, expect, it, vi } from "vitest";

import { CURRENT_CHECKPOINT_VERSIONS } from "../src/lib/ai/course-generation/versions";
import type { CourseContext } from "../src/lib/ai/deepagent/course-kg-context";
import type { LessonPlannerInvoke } from "../src/lib/ai/course-generation/lesson-planner";
import type { LessonGenerationClaim } from "../src/lib/courses/lesson-generation-jobs";
import type { LessonGenerationContext } from "../src/lib/courses/lesson-generation-context";
import type { LessonJobStore } from "../src/lib/courses/lesson-generation-processor";

// Time-budget behaviour of lesson generation inside an executor slice: what a
// slice leaves behind when it stops, and what the next slice redoes.

const CONCEPTS = ["c1", "c2"];
const WI = "give the writer a concrete angle for this block";

const kg: CourseContext = {
  learningPathType: "linear",
  graphId: "biology",
  startTopic: {
    topicId: "t1",
    name: "Photosynthesis",
    concepts: CONCEPTS.map((conceptId, index) => ({
      conceptId,
      name: `Concept ${index + 1}`,
      defaultOrder: index + 1,
      visual: "diagram" as const,
      visualHint: "Diagram the mechanism.",
    })),
  },
  targetConceptId: "c1",
  nextTopic: null,
};

const ir = {
  v: 2,
  lesson: ["Photosynthesis Foundations", 35],
  blocks: [
    [1, "T", "hook", ["c1"], "hook", WI],
    [2, "T", "roadmap", CONCEPTS, "roadmap", WI],
    [3, "T", "explanation", ["c1"], "explain c1", WI],
    [4, "T", "example", ["c1"], "example c1", WI],
    [5, "V", "deepening", ["c1"], "visual c1", WI],
    [6, "Q", "assessment", ["c1"], "quiz c1", WI],
    [7, "T", "explanation", ["c2"], "explain c2", WI],
    [8, "T", "example", ["c2"], "example c2", WI],
    [9, "V", "example", ["c2"], "visual example c2", WI],
    [10, "V", "deepening", ["c2"], "visual c2", WI],
    [11, "Q", "assessment", ["c2"], "quiz c2", WI],
    [12, "V", "transfer", CONCEPTS, "transfer simulation", WI],
    [13, "T", "summary", CONCEPTS, "summary", WI],
  ],
};

type Checkpoint = { checkpointKey: string; kind: "plan" | "batch"; payload: unknown; versions: typeof CURRENT_CHECKPOINT_VERSIONS };

function makeStore() {
  const state = { checkpoints: [] as Checkpoint[], deletedPlan: false, deletedBatches: false, published: false };
  const store: LessonJobStore = {
    async updateStage() {
      return true;
    },
    async incrementProgress() {
      return true;
    },
    async loadCheckpoints() {
      return state.checkpoints.map((cp) => ({ ...cp }));
    },
    async upsertCheckpoint(_fence, cp) {
      const entry = { checkpointKey: cp.checkpointKey, kind: cp.kind, payload: cp.payload, versions: cp.versions };
      const index = state.checkpoints.findIndex((existing) => existing.checkpointKey === cp.checkpointKey);
      if (index >= 0) state.checkpoints[index] = entry;
      else state.checkpoints.push(entry);
      return true;
    },
    async deleteBatchCheckpoints() {
      state.deletedBatches = true;
      state.checkpoints = state.checkpoints.filter((cp) => cp.kind !== "batch");
      return true;
    },
    async deletePlanAndDependents() {
      state.deletedPlan = true;
      state.checkpoints = [];
      return true;
    },
    async publish() {
      state.published = true;
      return { ok: true };
    },
    async publishPartial() {
      return { ok: true };
    },
  };
  return { store, state };
}

const claim = {
  job: { id: "ljob1", ownerId: "u1", courseId: "crs1", lessonId: "lsn1", attempts: 1, maxAttempts: 2 },
  workerId: "w1",
  leaseToken: "tok1",
  leaseExpiresAt: Date.now() + 300_000,
} as unknown as LessonGenerationClaim;

const ctx: LessonGenerationContext = {
  course: { id: "crs1", topic: "photosynthesis", graphId: "biology", lessons: [{ id: "lsn1" }] } as unknown as LessonGenerationContext["course"],
  lesson: { id: "lsn1", topicId: "t1" } as unknown as LessonGenerationContext["lesson"],
  kg,
};

type WriterJob = { order: number; type: string; conceptIds?: string[] };
type WriterInvoke = (input: { batch: { jobs: WriterJob[] } }) => Promise<unknown>;

function contentFor(job: WriterJob) {
  const title = `${job.type}${job.order}`;
  if (job.type === "visual") return { order: job.order, title, description: "d", engine: "mermaid", mermaidDefinition: "flowchart LR\nA-->B" };
  if (job.type === "quiz") {
    return {
      order: job.order,
      title,
      questions: (job.conceptIds ?? []).map((conceptId, index) => ({
        kind: "single",
        id: `q${index + 1}`,
        question: `q${index + 1}?`,
        choices: [{ id: "a", text: "A" }, { id: "b", text: "B" }],
        correctId: "a",
        conceptId,
      })),
    };
  }
  return { order: job.order, title, markdown: `body ${job.order}` };
}

const writeAll: WriterInvoke = async ({ batch }) => batch.jobs.map(contentFor);
const planOnce: LessonPlannerInvoke = async () => ir;

/** The processor reads its batch concurrency when the module loads. The budget
 * module is loaded with it: a fresh module graph has its own budget storage. */
async function loadProcessor(concurrency: number) {
  vi.resetModules();
  vi.stubEnv("LESSON_BATCH_CONCURRENCY", String(concurrency));
  const processor = await import("../src/lib/courses/lesson-generation-processor");
  const budget = await import("../src/lib/runtime/budget");
  return { processor, budget };
}

function run(
  processor: Awaited<ReturnType<typeof loadProcessor>>["processor"],
  store: LessonJobStore,
  invoke: { planner?: LessonPlannerInvoke; writer?: WriterInvoke } = {},
) {
  return processor.processLessonGenerationJob(claim, {
    store,
    loadContext: async () => ctx,
    settings: {},
    plannerInvoke: invoke.planner ?? planOnce,
    writerInvoke: (invoke.writer ?? writeAll) as never,
  });
}

afterEach(() => {
  vi.unstubAllEnvs();
});

describe("lesson generation under a time budget", () => {
  it("yields with unstarted batches, keeps finished checkpoints, and the next slice writes only the rest", async () => {
    const { processor, budget: { createExecutionBudget, isBudgetExhaustedError, runWithBudget } } = await loadProcessor(1);
    const { store, state } = makeStore();
    let clock = 1_000_000;
    const budget = createExecutionBudget({ softMs: 200_000, hardMs: 240_000, now: () => clock, startedAt: clock });
    let firstSliceWrites = 0;
    const writer: WriterInvoke = async (input) => {
      firstSliceWrites += 1;
      // The first batch uses up the slice: no other batch may start after it.
      clock += 210_000;
      return writeAll(input);
    };

    const outcome = await runWithBudget(budget, () => run(processor, store, { writer })).then(
      () => "completed",
      (error: unknown) => error,
    );
    budget.dispose();

    expect(outcome, String(outcome instanceof Error ? outcome.stack : outcome)).toSatisfy(isBudgetExhaustedError);
    expect(firstSliceWrites).toBe(1);
    expect(state.published).toBe(false);
    expect(state.deletedPlan).toBe(false);
    expect(state.deletedBatches).toBe(false);
    const batchesAfterFirstSlice = state.checkpoints.filter((cp) => cp.kind === "batch").length;
    expect(state.checkpoints.some((cp) => cp.kind === "plan")).toBe(true);
    expect(batchesAfterFirstSlice).toBe(1);

    let plannerCalls = 0;
    const writtenOrders: number[] = [];
    await run(processor, store, {
      planner: async () => {
        plannerCalls += 1;
        return ir;
      },
      writer: async (input) => {
        writtenOrders.push(...input.batch.jobs.map((job) => job.order));
        return writeAll(input);
      },
    });
    expect(plannerCalls).toBe(0);
    expect(state.published).toBe(true);
    const firstBatchOrders = (state.checkpoints.find((cp) => cp.kind === "batch")?.payload as { order?: number }[] | undefined) ?? [];
    expect(writtenOrders.length).toBe(13 - firstBatchOrders.length);
  });

  it("keeps the plan checkpoint state when planning stops at the budget", async () => {
    const { processor, budget: { BudgetExhaustedError, isBudgetExhaustedError } } = await loadProcessor(8);
    const { store, state } = makeStore();
    await expect(
      run(processor, store, {
        planner: async () => {
          throw new BudgetExhaustedError("planner stopped at the execution budget");
        },
      }),
    ).rejects.toSatisfy(isBudgetExhaustedError);
    expect(state.deletedPlan).toBe(false);
    expect(state.published).toBe(false);
  });

  it("stops the batches still in flight at the first real failure, and reports that failure", async () => {
    const { processor, budget: { createExecutionBudget, currentBudget, isBudgetExhaustedError, runWithBudget } } = await loadProcessor(8);
    const { store, state } = makeStore();
    const budget = createExecutionBudget({ softMs: 200_000, hardMs: 240_000 });
    let stoppedSiblings = 0;
    const writer: WriterInvoke = (input) => {
      if (input.batch.jobs.some((job) => job.order === 1)) {
        // A real failure (on every repair too), shortly after the others started.
        return new Promise((_, reject) => setTimeout(() => reject(new Error("writer exploded")), 20));
      }
      // Every other batch would run for minutes unless stopped.
      const signal = currentBudget()?.signal;
      return new Promise((_, reject) => {
        signal?.addEventListener("abort", () => {
          stoppedSiblings += 1;
          reject(signal.reason);
        }, { once: true });
      });
    };

    const startedAt = Date.now();
    const error = await runWithBudget(budget, () => run(processor, store, { writer })).then(
      () => undefined,
      (failure: unknown) => failure,
    );
    budget.dispose();

    expect(Date.now() - startedAt).toBeLessThan(5_000);
    expect(error).toBeInstanceOf(Error);
    expect((error as Error).message).toMatch(/writer exploded/);
    expect(isBudgetExhaustedError(error)).toBe(false);
    expect(stoppedSiblings).toBeGreaterThan(0);
    expect(budget.signal.aborted).toBe(false);
    expect(state.published).toBe(false);
  });
});
