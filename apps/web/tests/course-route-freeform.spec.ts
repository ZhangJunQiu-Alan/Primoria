import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mockState = vi.hoisted(() => ({
  requireAuthUser: vi.fn(),
  getOrCreateGeneratedGraph: vi.fn(),
  initializeCourseOutline: vi.fn(),
  enqueueLessonGenerationJob: vi.fn(),
  toLessonGenerationJobSummary: vi.fn(),
  recordLearningEvent: vi.fn(),
  getCourseIntake: vi.fn(),
  attachCourseIntake: vi.fn(),
}));

vi.mock("../src/lib/courses/course-intake-store", () => ({ getCourseIntake: mockState.getCourseIntake, attachCourseIntake: mockState.attachCourseIntake, courseIntakePreparationKey: () => "preparation_1" }));

vi.mock("../src/lib/auth/guard", () => ({
  requireAuthUser: mockState.requireAuthUser,
}));

vi.mock("../src/lib/knowledge-graph/generated-graph", () => ({
  getOrCreateGeneratedGraph: mockState.getOrCreateGeneratedGraph,
}));

vi.mock("../src/lib/ai/deepagent/course-generator", () => ({
  initializeCourseOutline: mockState.initializeCourseOutline,
}));

vi.mock("../src/lib/courses/lesson-generation-jobs", () => ({
  enqueueLessonGenerationJob: mockState.enqueueLessonGenerationJob,
  toLessonGenerationJobSummary: mockState.toLessonGenerationJobSummary,
}));

vi.mock("../src/lib/learning-events/store", () => ({
  recordLearningEvent: mockState.recordLearningEvent,
}));

function request(body: unknown) {
  return new Request("http://primoria.test/api/learning/course", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ intakeId: "intake_1", ...(body as object) }),
  });
}

describe("learning course route freeform topics", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockState.requireAuthUser.mockResolvedValue({ denied: null, user: { id: "usr_1" } });
    mockState.getCourseIntake.mockResolvedValue({ row: { id: "intake_1" }, intake: { ready: true, goal: "MCP 和 Agent 架构", language: "zh" } });
    mockState.initializeCourseOutline.mockResolvedValue({
      course: { id: "course_1" },
      firstLesson: { id: "lesson_1" },
      summary: { title: "MCP" },
      isNewCourse: true,
    });
    mockState.enqueueLessonGenerationJob.mockResolvedValue({
      kind: "queued",
      job: { id: "job_1" },
    });
    mockState.toLessonGenerationJobSummary.mockReturnValue({
      id: "job_1",
      courseId: "course_1",
      lessonId: "lesson_1",
      status: "queued",
      stage: "queued",
      attempts: 0,
      maxAttempts: 2,
      progressCompleted: 0,
      progressTotal: 1,
      lastError: null,
      createdAt: 1,
      updatedAt: 1,
    });
    vi.spyOn(console, "error").mockImplementation(() => {});
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("stops instead of creating a freeform course when generated graph creation fails", async () => {
    mockState.getOrCreateGeneratedGraph.mockResolvedValue(null);
    const { POST } = await import("../src/app/api/learning/course/route");

    const response = await POST(request({ topic: "MCP 和 Agent 架构", language: "zh" }));
    const body = await response.json();

    expect(response.status).toBe(503);
    expect(body.error).toBe("Course creation failed. Please retry.");
    expect(mockState.getOrCreateGeneratedGraph).toHaveBeenCalledWith({
      topic: "MCP 和 Agent 架构",
      language: "zh",
    });
    expect(mockState.initializeCourseOutline).not.toHaveBeenCalled();
    expect(mockState.enqueueLessonGenerationJob).not.toHaveBeenCalled();
  });

  it("passes the generated graph into course initialization when graph creation succeeds", async () => {
    const graph = { graphId: "gen_mcp_agent_architecture_12345678", subject: "MCP Agent Architecture", topics: [] };
    mockState.getOrCreateGeneratedGraph.mockResolvedValue({ graph, created: true });
    const { POST } = await import("../src/app/api/learning/course/route");

    const response = await POST(request({ topic: "MCP 和 Agent 架构" }));
    const body = await response.json();

    expect(response.status).toBe(202);
    expect(body).toMatchObject({ courseId: "course_1", lessonId: "lesson_1" });
    expect(mockState.initializeCourseOutline).toHaveBeenCalledWith({
      ownerId: "usr_1",
      topic: "MCP 和 Agent 架构",
      source: "cold_start",
      language: "zh",
      preparationKey: "preparation_1",
      generatedGraph: graph,
    });
    expect(mockState.enqueueLessonGenerationJob).toHaveBeenCalledWith({
      ownerId: "usr_1",
      courseId: "course_1",
      lessonId: "lesson_1",
    });
  });

  it("validates and forwards a goal-scoped curated concept set", async () => {
    const learningGoal = "我想要学习面向深度学习的线性代数";
    mockState.getCourseIntake.mockResolvedValue({ row: { id: "intake_1" }, intake: { ready: true, goal: learningGoal, language: "zh" } });
    const targetConceptIds = ["c_mit1806_matrix_ops", "c_mit1806_linear_transformations"];
    const { POST } = await import("../src/app/api/learning/course/route");

    const response = await POST(
      request({
        graphId: "linear_algebra",
        startTopicId: "t_mit1806_linear_equations_mit1806_matrix_ops",
        targetConceptId: targetConceptIds[0],
        targetConceptIds,
        scope: "goal",
        learningGoal,
        language: "zh",
      }),
    );

    expect(response.status).toBe(202);
    expect(mockState.initializeCourseOutline).toHaveBeenCalledWith(
      expect.objectContaining({
        ownerId: "usr_1",
        topic: learningGoal,
        language: "zh",
        kgContext: expect.objectContaining({
          graphId: "linear_algebra",
          scope: "goal",
          learningGoal,
          targetConceptIds,
        }),
      }),
    );
  });

  it("rejects missing, foreign and unanswered intakes before any model call or write", async () => {
    const { POST } = await import("../src/app/api/learning/course/route");
    for (const intake of [null, { row: { id: "intake_1" }, intake: { ready: false } }]) {
      mockState.getCourseIntake.mockResolvedValue(intake);
      const response = await POST(request({ topic: "Python" }));
      expect(response.status).toBe(409);
      expect(mockState.getOrCreateGeneratedGraph).not.toHaveBeenCalled();
      expect(mockState.initializeCourseOutline).not.toHaveBeenCalled();
      expect(mockState.enqueueLessonGenerationJob).not.toHaveBeenCalled();
    }
  });

  it("builds from a learner's long query (the copilot's fallback topic)", async () => {
    mockState.getOrCreateGeneratedGraph.mockResolvedValue({ graph: { graphId: "gen_long_1", subject: "Long", topics: [] }, created: true });
    const { POST } = await import("../src/app/api/learning/course/route");
    const response = await POST(request({ topic: "I want to learn linear algebra for machine learning. ".repeat(12) }));
    expect(response.status).toBe(202);
    expect(mockState.initializeCourseOutline).toHaveBeenCalledWith(expect.objectContaining({ topic: "MCP 和 Agent 架构" }));
  });

  it("answers a malformed request with 400 and a failed build with 503, not as an invalid topic", async () => {
    const { POST } = await import("../src/app/api/learning/course/route");
    const malformed = await POST(request({ topic: "" }));
    expect(malformed.status).toBe(400);
    expect(await malformed.json()).toMatchObject({ code: "invalid_request" });

    const { z } = await import("zod");
    mockState.getOrCreateGeneratedGraph.mockResolvedValue({ graph: { graphId: "gen_x_1", subject: "X", topics: [] }, created: true });
    mockState.initializeCourseOutline.mockRejectedValueOnce(new z.ZodError([]));
    const failed = await POST(request({ topic: "MCP" }));
    expect(failed.status).toBe(503);
    expect((await failed.json()).error).toBe("Course creation failed. Please retry.");
  });
});
