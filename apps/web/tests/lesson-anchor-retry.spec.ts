import { beforeEach, describe, expect, it, vi } from "vitest";

// The jobs that run after a completed lesson (learning progress, fact
// extraction) read the course and the graph separately. A folder rebuild
// committing between the reads pairs the lesson's old topic with the new
// graph: the anchor is read once more, so a lesson that is still valid is
// not failed for good.

const state = vi.hoisted(() => ({ getCourse: vi.fn(), resolveCourseTopicGraph: vi.fn() }));

vi.mock("@/lib/courses/store", () => ({ getCourse: state.getCourse }));
vi.mock("@/lib/courses/course-graph", () => ({ resolveCourseTopicGraph: state.resolveCourseTopicGraph }));

const graphId = "mat_0123456789abcdef";
const graph = {
  graphId,
  subject: "Physics",
  topics: [{ topicId: "t_new", name: "Waves", nameZh: null, defaultOrder: 1, conceptIds: [{ conceptId: "c1", name: "c1", nameZh: null, defaultOrder: 1 }], successors: [], prereqTopics: [], isRoot: true }],
  conceptEdges: [],
};
const course = (topicId: string) => ({
  id: "crs_1",
  graphId,
  lessons: [{ id: "lsn_1", title: "Waves", topicId, conceptIds: ["c1"], status: "generated", sortKey: 1, role: "new" }],
});

beforeEach(() => {
  vi.resetAllMocks();
  state.resolveCourseTopicGraph.mockResolvedValue(graph);
});

describe("lesson anchor", () => {
  it("reads again once when a rebuild re-anchored the lesson between the course and graph reads", async () => {
    state.getCourse.mockResolvedValueOnce(course("t_old")).mockResolvedValueOnce(course("t_new"));
    const { loadLessonAnchor } = await import("../src/lib/courses/lesson-anchor");
    const anchor = await loadLessonAnchor({ ownerId: "u1", courseId: "crs_1", lessonId: "lsn_1" });
    expect(anchor.topic.topicId).toBe("t_new");
    expect(anchor.lesson.topicId).toBe("t_new");
    expect(state.getCourse).toHaveBeenCalledTimes(2);
  });

  it("reads again when the old topic survived but its concept moved to another topic", async () => {
    // The reorder moved c1 to t_new and left t_old in place with c2.
    state.resolveCourseTopicGraph.mockResolvedValue({
      ...graph,
      topics: [
        { ...graph.topics[0], topicId: "t_old", conceptIds: [{ conceptId: "c2", name: "c2", nameZh: null, defaultOrder: 1 }] },
        graph.topics[0],
      ],
    });
    state.getCourse.mockResolvedValueOnce(course("t_old")).mockResolvedValueOnce(course("t_new"));
    const { loadLessonAnchor } = await import("../src/lib/courses/lesson-anchor");
    const anchor = await loadLessonAnchor({ ownerId: "u1", courseId: "crs_1", lessonId: "lsn_1" });
    expect(anchor.topic.topicId).toBe("t_new");
    expect(anchor.topic.conceptIds.map((concept) => concept.conceptId)).toEqual(["c1"]);
    expect(state.getCourse).toHaveBeenCalledTimes(2);
  });

  it("keeps a lesson anchored by its topic alone, or whose concepts all left the graph", async () => {
    const { staleTopicAnchor } = await import("../src/lib/courses/lesson-anchor");
    expect(staleTopicAnchor(graph, { topicId: "t_new", conceptIds: [] })).toBe(false);
    expect(staleTopicAnchor(graph, { topicId: "t_new", conceptIds: ["gone"] })).toBe(false);
    expect(staleTopicAnchor(graph, { topicId: "t_new", conceptIds: ["gone", "c1"] })).toBe(false);
    expect(staleTopicAnchor(graph, { topicId: "t_other", conceptIds: ["c1"] })).toBe(true);
  });

  it("fails with a context error when the topic is still missing on the second read", async () => {
    state.getCourse.mockResolvedValue(course("t_old"));
    const { loadLessonAnchor } = await import("../src/lib/courses/lesson-anchor");
    const { ContextError } = await import("../src/lib/ai/course-generation/generation-errors");
    await expect(loadLessonAnchor({ ownerId: "u1", courseId: "crs_1", lessonId: "lsn_1" })).rejects.toBeInstanceOf(ContextError);
    expect(state.getCourse).toHaveBeenCalledTimes(2);
  });

  it("reads a generated lesson whose concepts all left the graph as it was published", async () => {
    // Its lecture was deleted: the lesson was kept on its old topic, which the
    // rebuilt graph does not have (or uses for other concepts).
    const orphan = (topicId: string, status = "generated") => ({
      ...course(topicId),
      lessons: [{ id: "lsn_1", title: "Old lecture", topicId, conceptIds: ["gone"], status, sortKey: 1, role: "new" }],
    });
    const { loadLessonAnchor } = await import("../src/lib/courses/lesson-anchor");
    for (const topicId of ["t_old", "t_new"]) {
      state.getCourse.mockResolvedValue(orphan(topicId));
      const anchor = await loadLessonAnchor({ ownerId: "u1", courseId: "crs_1", lessonId: "lsn_1" });
      expect(anchor.historical).toBe(true);
      expect(anchor.topic).toMatchObject({ topicId, name: "Old lecture", conceptIds: [] });
    }
    // Not a lesson that was published: it is not kept, so this is an error.
    state.getCourse.mockResolvedValue(orphan("t_old", "planned"));
    const { ContextError } = await import("../src/lib/ai/course-generation/generation-errors");
    await expect(loadLessonAnchor({ ownerId: "u1", courseId: "crs_1", lessonId: "lsn_1" })).rejects.toBeInstanceOf(ContextError);
  });

  it("reads a generated topic-only lesson whose topic left the graph as published, and keeps its topic while it stays", async () => {
    const topicOnly = (topicId: string, status = "generated") => ({
      ...course(topicId),
      lessons: [{ id: "lsn_1", title: "Practice", topicId, conceptIds: [], status, sortKey: 1, role: "remediation" }],
    });
    const { loadLessonAnchor } = await import("../src/lib/courses/lesson-anchor");
    state.getCourse.mockResolvedValue(topicOnly("t_gone"));
    const gone = await loadLessonAnchor({ ownerId: "u1", courseId: "crs_1", lessonId: "lsn_1" });
    expect(gone).toMatchObject({ historical: true, topic: { topicId: "t_gone", name: "Practice", conceptIds: [] } });
    state.getCourse.mockResolvedValue(topicOnly("t_new"));
    const kept = await loadLessonAnchor({ ownerId: "u1", courseId: "crs_1", lessonId: "lsn_1" });
    expect(kept.historical).toBeUndefined();
    expect(kept.topic.conceptIds.map((concept) => concept.conceptId)).toEqual(["c1"]);
    state.getCourse.mockResolvedValue(topicOnly("t_gone", "planned"));
    const { ContextError } = await import("../src/lib/ai/course-generation/generation-errors");
    await expect(loadLessonAnchor({ ownerId: "u1", courseId: "crs_1", lessonId: "lsn_1" })).rejects.toBeInstanceOf(ContextError);
  });

  it("reads again before taking a lesson as kept: a rebuild between the reads may have re-anchored it", async () => {
    // First read: the old outline (lesson on t_old with concept c_old) with
    // the new graph. Second: the outline the rebuild committed.
    state.getCourse
      .mockResolvedValueOnce({ ...course("t_old"), lessons: [{ ...course("t_old").lessons[0], conceptIds: ["c_old"] }] })
      .mockResolvedValueOnce(course("t_new"));
    const { loadLessonAnchor } = await import("../src/lib/courses/lesson-anchor");
    const anchor = await loadLessonAnchor({ ownerId: "u1", courseId: "crs_1", lessonId: "lsn_1" });
    expect(anchor.historical).toBeUndefined();
    expect(anchor.topic.topicId).toBe("t_new");
    expect(state.getCourse).toHaveBeenCalledTimes(2);
  });

  it("does not read again on an error that is not about the anchor", async () => {
    state.getCourse.mockRejectedValue(new Error("connection reset"));
    const { loadLessonAnchor } = await import("../src/lib/courses/lesson-anchor");
    await expect(loadLessonAnchor({ ownerId: "u1", courseId: "crs_1", lessonId: "lsn_1" })).rejects.toThrow("connection reset");
    expect(state.getCourse).toHaveBeenCalledTimes(1);
  });
});
