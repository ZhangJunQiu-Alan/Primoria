import { beforeEach, describe, expect, it, vi } from "vitest";
import type { Course, CourseBlock } from "../src/lib/courses/types";

const invoke = vi.hoisted(() => vi.fn());
const plainInvoke = vi.hoisted(() => vi.fn());
const findReusableImage = vi.hoisted(() => vi.fn());
const finalizeImageBlocks = vi.hoisted(() => vi.fn());
const getMaterialGraph = vi.hoisted(() => vi.fn());
vi.mock("../src/lib/materials/material-graph-store", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../src/lib/materials/material-graph-store")>()),
  getMaterialGraph,
}));
vi.mock("../src/lib/ai/deepagent/model", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../src/lib/ai/deepagent/model")>()),
  createTutorModel: () => ({ withStructuredOutput: () => ({ invoke }), invoke: plainInvoke }),
}));
// Imaging is covered elsewhere; here the editor's brief is what matters.
vi.mock("../src/lib/ai/media/image-builder", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../src/lib/ai/media/image-builder")>()),
  findReusableImage,
  finalizeImageBlocks,
}));
import { generateBlock } from "../src/lib/ai/deepagent/course-generator";
import { BudgetExhaustedError, createExecutionBudget, isBudgetExhaustedError, runWithBudget } from "../src/lib/runtime/budget";

const course = { title: "Biology", topic: "Photosynthesis", language: "en", lessons: [{ blocks: [] }] } as unknown as Course;
const brief = {
  title: "Inside a chloroplast",
  learningGoal: "Locate where light reactions happen",
  imageKind: "structure_diagram",
  prompt: "A chloroplast cross-section with labelled thylakoid stacks and stroma.",
  alt: "A chloroplast cross-section with stacked thylakoids labelled and the surrounding stroma shaded.",
  caption: "Light reactions run in the thylakoid membranes; the Calvin cycle runs in the stroma.",
};
const addImage = () => generateBlock({ course, targetType: "image", instruction: "add a chloroplast picture" });

describe("editor image brief", () => {
  beforeEach(() => {
    invoke.mockReset();
    plainInvoke.mockReset();
    findReusableImage.mockReset().mockResolvedValue(null);
    finalizeImageBlocks.mockReset().mockImplementation(async (blocks: CourseBlock[]) => blocks);
  });

  it("scopes a material lesson's picture by the lesson's sources, as the lesson worker does", async () => {
    const { materialGroundingKey } = await import("../src/lib/courses/lesson-grounding");
    const source: CourseBlock = { id: "src", type: "text", markdown: "Lenses", conceptIds: ["c1"] } as CourseBlock;
    const lesson = { id: "lsn_1", topicId: "t1", conceptIds: ["c1"], blocks: [source] };
    const materialCourse = { ...course, graphId: "mat_0123456789abcdef", lessons: [lesson] } as unknown as Course;
    const graph = { graphId: "mat_0123456789abcdef", subject: "Optics", topics: [{ topicId: "t1", name: "Lenses", nameZh: null, defaultOrder: 1, conceptIds: [{ conceptId: "c1", name: "Focus", nameZh: null, defaultOrder: 1 }], successors: [], prereqTopics: [], isRoot: true }], conceptEdges: [] };
    const record = (materialId: string) => ({ graph, conceptSources: { c1: [{ materialId, chunkOrdinal: 0 }] } });
    const transform = () => generateBlock({ course: materialCourse, targetType: "image", instruction: "draw it", sourceBlock: source, ownerId: "u1" });
    const scopes: unknown[] = [];
    for (const materialId of ["lecture_a", "lecture_b"]) {
      getMaterialGraph.mockResolvedValueOnce(record(materialId));
      invoke.mockResolvedValueOnce(brief);
      await transform();
      const scope = findReusableImage.mock.lastCall?.[1].cacheScope;
      expect(scope).toBe(materialGroundingKey(record(materialId) as never, lesson));
      expect(finalizeImageBlocks.mock.lastCall?.[1]).toMatchObject({ ownerId: "u1", cacheScope: scope });
      scopes.push(scope);
    }
    // Lecture A deleted: c1 now comes from lecture B, and A's picture is not found.
    expect(scopes[0]).not.toBe(scopes[1]);

    // The lesson's concepts all left the graph: a scope of its own.
    getMaterialGraph.mockResolvedValueOnce({ graph: { ...graph, topics: [] }, conceptSources: {} });
    invoke.mockResolvedValueOnce(brief);
    await transform();
    expect(findReusableImage.mock.lastCall?.[1].cacheScope).toBe("lesson:lsn_1");
  });

  it("writes a fresh brief when the optional reusable-image lookup fails", async () => {
    findReusableImage.mockRejectedValueOnce(new Error("media cache unavailable"));
    invoke.mockResolvedValueOnce(brief);
    await expect(generateBlock({
      course,
      targetType: "image",
      instruction: "add a chloroplast picture",
      sourceBlock: { id: "source", type: "text", markdown: "Chloroplasts", conceptIds: ["chloroplast"] },
    })).resolves.toMatchObject({ type: "image", title: brief.title, caption: brief.caption });
    expect(findReusableImage).toHaveBeenCalledWith(["chloroplast"], { ownerId: null, cacheScope: null, language: "en" });
    expect(invoke).toHaveBeenCalledTimes(1);
  });

  it("asks once more when alt and caption are unusable", async () => {
    invoke.mockResolvedValueOnce({ ...brief, caption: brief.alt }).mockResolvedValueOnce(brief);
    await expect(addImage()).resolves.toMatchObject({ type: "image", title: brief.title, caption: brief.caption });
    expect(invoke).toHaveBeenCalledTimes(2);
    expect(invoke.mock.calls[1][0][1].content).toContain("alt must differ from caption");
  });

  it("fails as an editor error instead of a broken image after the repair", async () => {
    invoke.mockResolvedValue({ ...brief, caption: "It needs light to2 run." });
    await expect(addImage()).rejects.toThrow('Could not generate a usable "image" block.');
    expect(invoke).toHaveBeenCalledTimes(2);
  });
});

describe("editor block calls under the request's time budget", () => {
  beforeEach(() => {
    invoke.mockReset();
    plainInvoke.mockReset();
    findReusableImage.mockReset().mockResolvedValue(null);
  });

  it("passes the budget's signal to the model and skips the fallback once time is up", async () => {
    const budget = createExecutionBudget({ softMs: 60_000, hardMs: 60_000 });
    invoke.mockRejectedValueOnce(new BudgetExhaustedError());
    const outcome = await runWithBudget(budget, () => generateBlock({ course, targetType: "text", instruction: "add a recap" })).then(() => null, (error: unknown) => error);
    budget.dispose();
    expect(isBudgetExhaustedError(outcome)).toBe(true);
    expect(invoke.mock.calls[0][1].signal).toBeInstanceOf(AbortSignal);
    expect(plainInvoke).not.toHaveBeenCalled();
  });

  it("does not start an image brief repair after the budget ran out", async () => {
    const parent = new AbortController();
    const budget = createExecutionBudget({ softMs: 60_000, hardMs: 60_000, parentSignal: parent.signal });
    invoke.mockImplementationOnce(async () => {
      parent.abort(new BudgetExhaustedError());
      return { ...brief, caption: brief.alt };
    });
    const outcome = await runWithBudget(budget, addImage).then(() => null, (error: unknown) => error);
    budget.dispose();
    expect(isBudgetExhaustedError(outcome)).toBe(true);
    expect(invoke).toHaveBeenCalledTimes(1);
  });
});
