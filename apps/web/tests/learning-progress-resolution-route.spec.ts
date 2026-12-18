import { beforeEach, describe, expect, it, vi } from "vitest";

const state = vi.hoisted(() => ({
  requireAuthUser: vi.fn(),
  getLearningProgressJob: vi.fn(),
  resolveLearningProgressDecision: vi.fn(),
  getCourse: vi.fn(),
  insertPlannedLesson: vi.fn(),
  lockCourse: vi.fn(),
  readLessonStatus: vi.fn(),
  remediationSortKey: vi.fn(),
  resolveRemediationTarget: vi.fn(),
  courseGraphTeachable: vi.fn(),
  enqueueLessonGenerationJob: vi.fn(),
  transaction: vi.fn(),
}));

vi.mock("@/lib/auth/guard", () => ({ requireAuthUser: state.requireAuthUser }));
vi.mock("@/lib/db/client", () => ({ getDb: () => ({ transaction: state.transaction }) }));
vi.mock("@/lib/courses/store", () => ({
  getCourse: state.getCourse,
  insertPlannedLesson: state.insertPlannedLesson,
  lockCourse: state.lockCourse,
  readLessonStatus: state.readLessonStatus,
  remediationSortKey: state.remediationSortKey,
}));
vi.mock("@/lib/courses/course-topic", () => ({ resolveRemediationTarget: state.resolveRemediationTarget }));
vi.mock("@/lib/materials/folder-graph-teachable", () => ({ courseGraphTeachable: state.courseGraphTeachable }));
vi.mock("@/lib/courses/learning-progress-jobs", () => ({
  getLearningProgressJob: state.getLearningProgressJob,
  resolveLearningProgressDecision: state.resolveLearningProgressDecision,
}));
vi.mock("@/lib/courses/lesson-generation-jobs", () => ({
  enqueueLessonGenerationJob: state.enqueueLessonGenerationJob,
  toLessonGenerationJobSummary: (job: unknown) => job,
}));

function request(action: "accept" | "dismiss" = "accept") {
  return new Request("http://localhost/api/courses/c1/learning-progress/j1", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ action }),
  });
}

async function post(action: "accept" | "dismiss" = "accept") {
  const { POST } = await import("../src/app/api/courses/[id]/learning-progress/[jobId]/route");
  return POST(request(action), { params: Promise.resolve({ id: "c1", jobId: "j1" }) });
}

const lessons = [
  { id: "l1", topicId: "topic-a", sortKey: 1, status: "generated" },
  { id: "l2", topicId: "topic-a", sortKey: 2, status: "planned" },
  { id: "l3", topicId: "topic-b", sortKey: 3, status: "planned" },
];

describe("learning-progress resolution route", () => {
  beforeEach(() => {
    vi.resetAllMocks();
    state.requireAuthUser.mockResolvedValue({ denied: null, user: { id: "u1" } });
    state.transaction.mockImplementation(async (run: (tx: object) => Promise<unknown>) => run({ tx: true }));
    state.getCourse.mockResolvedValue({ id: "c1", lessons });
    state.lockCourse.mockResolvedValue(true);
    state.readLessonStatus.mockResolvedValue("planned");
    state.resolveRemediationTarget.mockImplementation(async (_tx: unknown, input: { topicId: string | null }) => ({ topicId: input.topicId, conceptIds: [] }));
    state.insertPlannedLesson.mockResolvedValue({ id: "rem_j1" });
    state.remediationSortKey.mockResolvedValue(1.25);
    state.courseGraphTeachable.mockResolvedValue(true);
    state.resolveLearningProgressDecision.mockResolvedValue({ id: "j1", lessonId: "l1", updatedAt: 10 });
    state.enqueueLessonGenerationJob.mockResolvedValue({ kind: "queued", job: { id: "lesson-job" } });
  });

  it("materializes the exact target lesson inside the same transaction as acceptance", async () => {
    state.getLearningProgressJob.mockResolvedValue({
      id: "j1",
      courseId: "c1",
      lessonId: "l1",
      decisionStatus: "pending",
      decision: {
        kind: "next",
        reason: "next",
        targetLessonId: "l2",
        targetTopicId: "topic-b",
        targetConceptId: null,
        proposedSortKey: null,
        proposedTitle: null,
        nextLessonTitle: "Second bundle",
      },
    });

    const response = await post();
    expect(response.status).toBe(202);
    expect(await response.json()).toMatchObject({ lessonId: "l2" });
    expect(state.resolveLearningProgressDecision).toHaveBeenCalledWith("j1", "u1", "accepted", expect.anything());
    // The course is locked before the recommendation row (deletion's order).
    expect(state.lockCourse).toHaveBeenCalledWith(expect.anything(), "c1", "u1");
    expect(state.lockCourse.mock.invocationCallOrder[0]).toBeLessThan(state.resolveLearningProgressDecision.mock.invocationCallOrder[0]);
    expect(state.enqueueLessonGenerationJob).toHaveBeenCalledWith(
      { ownerId: "u1", courseId: "c1", lessonId: "l2" },
      expect.anything(),
    );
  });

  it("uses the immediate next lesson for a legacy decision without targetLessonId", async () => {
    state.getLearningProgressJob.mockResolvedValue({
      id: "j1",
      courseId: "c1",
      lessonId: "l1",
      decisionStatus: "pending",
      decision: {
        kind: "next",
        reason: "legacy",
        targetTopicId: "topic-b",
        targetConceptId: null,
        proposedSortKey: null,
        proposedTitle: null,
        nextLessonTitle: "Old title",
      },
    });

    const response = await post();
    expect(response.status).toBe(202);
    expect(await response.json()).toMatchObject({ lessonId: "l2" });
  });

  it("retires a recommendation whose target was already missing from the outline (409)", async () => {
    state.getLearningProgressJob.mockResolvedValue({
      id: "j1",
      courseId: "c1",
      lessonId: "l1",
      decisionStatus: "pending",
      decision: {
        kind: "next",
        reason: "missing",
        targetLessonId: "missing",
        targetTopicId: null,
        targetConceptId: null,
        proposedSortKey: null,
        proposedTitle: null,
        nextLessonTitle: "Missing",
      },
    });

    state.readLessonStatus.mockResolvedValue(null);
    const response = await post();
    expect(response.status).toBe(409);
    expect(await response.json()).toMatchObject({ code: "recommendation_obsolete" });
    expect(state.lockCourse).toHaveBeenCalled();
    expect(state.resolveLearningProgressDecision).toHaveBeenCalledWith("j1", "u1", "dismissed", expect.anything());
    expect(state.resolveLearningProgressDecision).not.toHaveBeenCalledWith("j1", "u1", "accepted", expect.anything());
    expect(state.enqueueLessonGenerationJob).not.toHaveBeenCalled();
  });

  it("retires a legacy recommendation whose lesson has no next lesson left (409)", async () => {
    state.getCourse.mockResolvedValue({ id: "c1", lessons: [lessons[0]] });
    state.getLearningProgressJob.mockResolvedValue({
      id: "j1",
      courseId: "c1",
      lessonId: "l1",
      decisionStatus: "pending",
      decision: { kind: "next", reason: "next", targetTopicId: null, targetConceptId: null, proposedSortKey: null, proposedTitle: null, nextLessonTitle: "Second" },
    });
    const response = await post();
    expect(response.status).toBe(409);
    expect(state.readLessonStatus).not.toHaveBeenCalled();
    expect(state.resolveLearningProgressDecision).toHaveBeenCalledWith("j1", "u1", "dismissed", expect.anything());
    expect(state.enqueueLessonGenerationJob).not.toHaveBeenCalled();
  });

  const remediation = {
    kind: "remediation",
    reason: "weak",
    targetLessonId: null,
    targetTopicId: "topic-a",
    targetConceptId: null,
    proposedSortKey: 1.5,
    proposedTitle: "Practice",
    nextLessonTitle: null,
  };

  it("accepts a recommendation only into the course it was made for", async () => {
    state.getLearningProgressJob.mockResolvedValue({ id: "j1", courseId: "other", lessonId: "l1", decisionStatus: "pending", decision: remediation });
    const response = await post();
    expect(response.status).toBe(404);
    expect(state.resolveLearningProgressDecision).not.toHaveBeenCalled();
    expect(state.insertPlannedLesson).not.toHaveBeenCalled();
  });

  it("retires a recommendation whose target lesson was removed meanwhile (409)", async () => {
    state.getLearningProgressJob.mockResolvedValue({
      id: "j1",
      courseId: "c1",
      lessonId: "l1",
      decisionStatus: "pending",
      decision: { kind: "next", reason: "next", targetLessonId: "l2", targetTopicId: "topic-b", targetConceptId: null, proposedSortKey: null, proposedTitle: null, nextLessonTitle: "Second" },
    });
    state.readLessonStatus.mockResolvedValue(null);
    const response = await post();
    expect(response.status).toBe(409);
    expect(await response.json()).toMatchObject({ code: "recommendation_obsolete" });
    expect(state.resolveLearningProgressDecision).toHaveBeenCalledWith("j1", "u1", "dismissed", expect.anything());
    expect(state.enqueueLessonGenerationJob).not.toHaveBeenCalled();
  });

  it("retires a next recommendation whose folder has no lecture left to teach its planned lesson (409)", async () => {
    state.getLearningProgressJob.mockResolvedValue({
      id: "j1",
      courseId: "c1",
      lessonId: "l1",
      decisionStatus: "pending",
      decision: { kind: "next", reason: "next", targetLessonId: "l2", targetTopicId: "topic-a", targetConceptId: null, proposedSortKey: null, proposedTitle: null, nextLessonTitle: "Second" },
    });
    state.courseGraphTeachable.mockResolvedValue(false);
    const response = await post();
    expect(response.status).toBe(409);
    expect(state.courseGraphTeachable).toHaveBeenCalledWith(expect.anything(), { courseId: "c1", ownerId: "u1" });
    expect(state.resolveLearningProgressDecision).toHaveBeenCalledWith("j1", "u1", "dismissed", expect.anything());
    expect(state.enqueueLessonGenerationJob).not.toHaveBeenCalled();

    // A generated target is still accepted: it only needs reading.
    vi.clearAllMocks();
    state.lockCourse.mockResolvedValue(true);
    state.readLessonStatus.mockResolvedValue("generated");
    state.resolveLearningProgressDecision.mockResolvedValue({ id: "j1", lessonId: "l1", updatedAt: 10 });
    state.courseGraphTeachable.mockResolvedValue(false);
    expect((await post()).status).toBe(200);
    expect(state.enqueueLessonGenerationJob).not.toHaveBeenCalled();
  });

  it("retires a remediation whose topic left the course's graph (409), inserting nothing", async () => {
    state.getLearningProgressJob.mockResolvedValue({ id: "j1", courseId: "c1", lessonId: "l1", decisionStatus: "pending", decision: remediation });
    state.resolveRemediationTarget.mockResolvedValue(null);
    const response = await post();
    expect(response.status).toBe(409);
    expect(state.resolveRemediationTarget).toHaveBeenCalledWith(expect.anything(), { courseId: "c1", ownerId: "u1", topicId: "topic-a", conceptId: null });
    expect(state.resolveLearningProgressDecision).toHaveBeenCalledWith("j1", "u1", "dismissed", expect.anything());
    expect(state.insertPlannedLesson).not.toHaveBeenCalled();
  });

  it("accepts a remediation whose topic is still taught", async () => {
    state.getLearningProgressJob.mockResolvedValue({ id: "j1", courseId: "c1", lessonId: "l1", decisionStatus: "pending", decision: remediation });
    const response = await post();
    expect(response.status).toBe(202);
    expect(state.insertPlannedLesson).toHaveBeenCalledWith(expect.objectContaining({ topicId: "topic-a", conceptIds: [], role: "remediation" }), expect.anything());
  });

  it("places a concept remediation where its concept is taught now, about that concept", async () => {
    state.getLearningProgressJob.mockResolvedValue({
      id: "j1", courseId: "c1", lessonId: "l1", decisionStatus: "pending",
      decision: { ...remediation, targetConceptId: "concept-x" },
    });
    state.resolveRemediationTarget.mockResolvedValue({ topicId: "topic-b", conceptIds: ["concept-x"] });
    const response = await post();
    expect(response.status).toBe(202);
    expect(state.resolveRemediationTarget).toHaveBeenCalledWith(expect.anything(), { courseId: "c1", ownerId: "u1", topicId: "topic-a", conceptId: "concept-x" });
    expect(state.insertPlannedLesson).toHaveBeenCalledWith(
      expect.objectContaining({ topicId: "topic-b", conceptIds: ["concept-x"], role: "remediation" }),
      expect.anything(),
    );
  });

  it("places a remediation by the course as it is now, under an exclusive course lock", async () => {
    state.getLearningProgressJob.mockResolvedValue({
      id: "j1", courseId: "c1", lessonId: "l1", decisionStatus: "pending",
      decision: { ...remediation, proposedSortKey: 1.5 },
    });
    const response = await post();
    expect(response.status).toBe(202);
    expect(state.lockCourse).toHaveBeenCalledWith(expect.anything(), "c1", "u1", "update");
    expect(state.remediationSortKey).toHaveBeenCalledWith(expect.anything(), { courseId: "c1", ownerId: "u1", afterLessonId: "l1" });
    expect(state.insertPlannedLesson).toHaveBeenCalledWith(expect.objectContaining({ sortKey: 1.25 }), expect.anything());
  });

  it("resolves nothing when the course is gone under its lock", async () => {
    state.getLearningProgressJob.mockResolvedValue({ id: "j1", courseId: "c1", lessonId: "l1", decisionStatus: "pending", decision: remediation });
    state.lockCourse.mockResolvedValue(false);
    const response = await post();
    expect(response.status).toBe(404);
    expect(state.resolveLearningProgressDecision).not.toHaveBeenCalled();
    expect(state.insertPlannedLesson).not.toHaveBeenCalled();
  });
});
