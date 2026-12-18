import { beforeEach, describe, expect, it, vi } from "vitest";

// The generation context is read in steps. A folder rebuild committing between
// them pairs the lesson's old topic anchor with the new graph: the load is
// retried once from scratch, so a still-valid lesson is not failed for good.

const state = vi.hoisted(() => ({ getCourse: vi.fn(), getMaterialGraph: vi.fn() }));

vi.mock("@/lib/courses/store", () => ({ getCourse: state.getCourse }));
vi.mock("@/lib/materials/material-graph-store", () => ({ getMaterialGraph: state.getMaterialGraph }));
vi.mock("@/lib/materials/folder-graph-teachable", () => ({ folderGraphTeachable: vi.fn(async () => true) }));
vi.mock("@/lib/db/client", () => ({ getDb: () => ({}) }));
vi.mock("@/lib/materials/grounding", () => ({ loadLessonSourceExcerpts: vi.fn(async () => ({ excerpts: [], citedRefCount: 0 })) }));
vi.mock("@/lib/mastery/owner-store", () => ({ listConceptMasteryByOwner: vi.fn(async () => []) }));
vi.mock("@/lib/learner-profile/store", () => ({ getLearnerProfile: vi.fn(async () => null) }));
vi.mock("@/lib/learner-facts/store", () => ({ listActiveFacts: vi.fn(async () => []) }));
vi.mock("@/lib/courses/course-graph", () => ({ resolveCourseTopicGraph: vi.fn(async () => null) }));
vi.mock("@/lib/courses/course-intake-store", () => ({ courseIntakeTeachingContext: vi.fn(async () => null) }));

const graphId = "mat_0123456789abcdef";
const concept = (conceptId: string) => ({ conceptId, name: conceptId, nameZh: null, defaultOrder: 1 });
const graph = {
  graphId,
  subject: "Physics",
  topics: [{ topicId: "t_new", name: "Waves", nameZh: null, defaultOrder: 1, conceptIds: [concept("c1")], successors: [], prereqTopics: [], isRoot: true }],
  conceptEdges: [],
};
const course = (topicId: string) => ({
  id: "crs_1",
  title: "Waves",
  graphId,
  language: "en",
  lessons: [{ id: "lsn_1", title: "Waves", topicId, conceptIds: ["c1"], status: "generating", sortKey: 1, role: "new" }],
});

beforeEach(() => {
  vi.resetAllMocks();
  state.getMaterialGraph.mockResolvedValue({ graphId, graph, materialIds: ["mat_a"], title: "Waves", language: "en", conceptSources: {} });
});

describe("lesson generation context", () => {
  it("reads again once when a rebuild re-anchored the lesson between two reads", async () => {
    const { loadLessonGenerationContext } = await import("../src/lib/courses/lesson-generation-context");
    // First read: the lesson still on the deleted lecture's topic; the graph
    // read after it is the rebuilt one. Second read: re-anchored.
    state.getCourse.mockResolvedValueOnce(course("t_old")).mockResolvedValueOnce(course("t_new"));
    const context = await loadLessonGenerationContext({ ownerId: "u1", courseId: "crs_1", lessonId: "lsn_1" });
    expect(context.lesson.topicId).toBe("t_new");
    expect(state.getCourse).toHaveBeenCalledTimes(2);
  });

  it("fails for good when the lesson is unteachable on the fresh read too", async () => {
    const { loadLessonGenerationContext } = await import("../src/lib/courses/lesson-generation-context");
    const { ContextError } = await import("../src/lib/ai/course-generation/generation-errors");
    state.getCourse.mockResolvedValue(course("t_old"));
    await expect(loadLessonGenerationContext({ ownerId: "u1", courseId: "crs_1", lessonId: "lsn_1" })).rejects.toBeInstanceOf(ContextError);
    expect(state.getCourse).toHaveBeenCalledTimes(2);
  });
});
