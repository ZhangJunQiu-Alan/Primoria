import { beforeEach, describe, expect, it, vi } from "vitest";

const routeState = vi.hoisted(() => ({
  requireConfiguredAuthUser: vi.fn(),
  getCourse: vi.fn(),
  markLessonProgress: vi.fn(),
  lockCourse: vi.fn(),
  lockLessonForQuiz: vi.fn(),
  recordLearningEvent: vi.fn(),
  enqueueLearningProgressJob: vi.fn(),
  enqueueExtractorJob: vi.fn(),
  applyQuizProgression: vi.fn(),
  currentRewardSnapshot: vi.fn(),
  getUserPreferences: vi.fn(),
  getDb: vi.fn(),
  hasDatabaseUrl: vi.fn(() => true),
}));

vi.mock("@/lib/auth/guard", () => ({
  requireConfiguredAuthUser: routeState.requireConfiguredAuthUser,
}));

vi.mock("@/lib/db/client", () => ({
  getDb: routeState.getDb,
  hasDatabaseUrl: routeState.hasDatabaseUrl,
}));

vi.mock("@/lib/courses/store", () => ({
  getCourse: routeState.getCourse,
  markLessonProgress: routeState.markLessonProgress,
  lockCourse: routeState.lockCourse,
  lockLessonForQuiz: routeState.lockLessonForQuiz,
}));

vi.mock("@/lib/learning-events/store", () => ({
  recordLearningEvent: routeState.recordLearningEvent,
}));

vi.mock("@/lib/courses/learning-progress-jobs", () => ({
  enqueueLearningProgressJob: routeState.enqueueLearningProgressJob,
}));

vi.mock("@/lib/courses/extractor-jobs", () => ({
  enqueueExtractorJob: routeState.enqueueExtractorJob,
}));

vi.mock("@/lib/gamification/store", () => ({
  applyQuizProgression: routeState.applyQuizProgression,
  currentRewardSnapshot: routeState.currentRewardSnapshot,
}));

vi.mock("@/lib/settings/user-settings", () => ({
  getUserPreferences: routeState.getUserPreferences,
}));

type TxOptions = {
  attemptedBlockIds?: string[];
  /** Attempts with the quiz definition they answered (null: recorded before it was kept). */
  attempted?: { blockId: string; quizDigest: string | null }[];
  insertError?: Error;
  existingAttempt?: {
    id: string;
    answers: unknown;
    score: number;
    total: number;
  };
};

function makeTx(opts: TxOptions = {}) {
  const inserted: Array<Record<string, unknown>> = [];
  const tx = {
    insert: () => ({
      values: (row: Record<string, unknown>) => {
        const created = !opts.existingAttempt;
        if (created) inserted.push(row);
        return {
          onConflictDoNothing: () => ({
            returning: async () => {
              if (opts.insertError) throw opts.insertError;
              return created ? [{ id: row.id }] : [];
            },
          }),
        };
      },
    }),
    select: () => ({
      from: () => ({
        where: async () => opts.existingAttempt ? [opts.existingAttempt] : [],
      }),
    }),
    selectDistinct: () => ({
      from: () => ({
        where: async () => opts.attempted ?? (opts.attemptedBlockIds ?? []).map((blockId) => ({ blockId, quizDigest: null })),
      }),
    }),
  };
  return { tx, inserted };
}

function installDb(opts: TxOptions = {}) {
  const { tx, inserted } = makeTx(opts);
  const transaction = vi.fn(async (fn: (tx: unknown) => Promise<unknown>) => fn(tx));
  routeState.getDb.mockReturnValue({ transaction, select: tx.select });
  return { tx, inserted, transaction };
}

const courseFixture = {
  id: "c1",
  graphId: "g1",
  lessons: [
    {
      id: "l1",
      blocks: [
        {
          id: "b1",
          type: "quiz",
          questions: [
            { id: "q1", kind: "single", prompt: "?", options: [], correctId: "a" },
            { id: "q2", kind: "truefalse", prompt: "?", correct: true },
          ],
        },
        { id: "b2", type: "quiz", questions: [{ id: "q3", kind: "single", prompt: "?", options: [], correctId: "x" }] },
      ],
    },
  ],
};

function lockedLesson(blocks: unknown[] | null, overrides: Record<string, unknown> = {}) {
  return blocks ? { blocks, status: "generated", progress: "not_started", role: "new", ...overrides } : null;
}

const SUBMISSION_ID = "00000000-0000-4000-8000-000000000001";

function quizRequest(body: unknown) {
  return new Request("http://localhost/api/courses/c1/quiz", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
}

async function postQuiz(body: unknown) {
  const { POST } = await import("../src/app/api/courses/[id]/quiz/route");
  const requestBody = body && typeof body === "object" && !("submissionId" in body)
    ? { ...body, submissionId: SUBMISSION_ID }
    : body;
  return POST(quizRequest(requestBody), { params: Promise.resolve({ id: "c1" }) });
}

describe("quiz route server-authoritative grading", () => {
  beforeEach(() => {
    vi.resetAllMocks();
    vi.spyOn(console, "error").mockImplementation(() => {});
    routeState.hasDatabaseUrl.mockReturnValue(true);
    routeState.requireConfiguredAuthUser.mockResolvedValue({ denied: null, user: { id: "u1" } });
    routeState.getCourse.mockResolvedValue(courseFixture);
    routeState.lockCourse.mockResolvedValue(true);
    routeState.lockLessonForQuiz.mockImplementation(async (_tx: unknown, input: { lessonId: string }) =>
      lockedLesson(courseFixture.lessons.find((lesson) => lesson.id === input.lessonId)?.blocks ?? null));
    routeState.recordLearningEvent.mockResolvedValue(undefined);
    routeState.enqueueLearningProgressJob.mockResolvedValue({ kind: "queued", job: {} });
    routeState.enqueueExtractorJob.mockResolvedValue({ kind: "queued", job: {} });
    routeState.getUserPreferences.mockResolvedValue({ contentLanguage: "auto", uiLanguage: null, timeZone: "UTC" });
    routeState.applyQuizProgression.mockResolvedValue({
      xpAwarded: 16,
      totalXp: 16,
      levelCode: "novice_explorer",
      levelUp: null,
      unlockedAchievements: [],
      completedQuests: [],
    });
    routeState.currentRewardSnapshot.mockResolvedValue({
      xpAwarded: 0,
      totalXp: 16,
      levelCode: "novice_explorer",
      levelUp: null,
      unlockedAchievements: [],
      completedQuests: [],
    });
  });

  it("recomputes score server-side and ignores client-sent score/total", async () => {
    const { inserted } = installDb({ attemptedBlockIds: ["b1"] }); // b2 unattempted → no completion

    const response = await postQuiz({
      blockId: "b1",
      answers: [
        { kind: "single", questionId: "q1", selectedId: "a" }, // correct
        { kind: "truefalse", questionId: "q2", selected: false }, // wrong
      ],
      score: 999,
      total: 1,
    });

    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({
      ok: true,
      persisted: true,
      score: 1,
      total: 2,
      rewards: { xpAwarded: 16, totalXp: 16 },
    });
    expect(inserted).toHaveLength(1);
    expect(inserted[0]).toMatchObject({ blockId: "b1", submissionId: SUBMISSION_ID, score: 1, total: 2, ownerId: "u1" });
    // Per-question evidence carries server-side grading.
    const events = routeState.recordLearningEvent.mock.calls.map(([event]) => event);
    expect(events).toHaveLength(2);
    expect(events[0]).toMatchObject({ type: "quiz.submit", questionId: "q1", isCorrect: true });
    expect(events[1]).toMatchObject({ type: "quiz.submit", questionId: "q2", isCorrect: false });
    expect(routeState.markLessonProgress).not.toHaveBeenCalled();
    expect(routeState.enqueueLearningProgressJob).not.toHaveBeenCalled();
  });

  it("locks the course first and answers 404 when it is gone, writing nothing", async () => {
    const { tx, inserted } = installDb();
    routeState.lockCourse.mockResolvedValue(false);

    const response = await postQuiz({
      blockId: "b1",
      answers: [
        { kind: "single", questionId: "q1", selectedId: "a" },
        { kind: "truefalse", questionId: "q2", selected: false },
      ],
    });

    expect(response.status).toBe(404);
    expect(routeState.lockCourse).toHaveBeenCalledWith(tx, "c1", "u1");
    expect(inserted).toHaveLength(0);
    expect(routeState.recordLearningEvent).not.toHaveBeenCalled();
  });

  it("writes nothing when the lesson was removed after grading (404) or its quiz changed (409)", async () => {
    const answers = [
      { kind: "single", questionId: "q1", selectedId: "a" },
      { kind: "truefalse", questionId: "q2", selected: false },
    ];
    for (const [blocks, status] of [[null, 404], [[], 404], ["changed", 409]] as const) {
      vi.clearAllMocks();
      const { inserted } = installDb();
      routeState.lockCourse.mockResolvedValue(true);
      const original = courseFixture.lessons[0].blocks!;
      routeState.lockLessonForQuiz.mockResolvedValue(lockedLesson(
        blocks === "changed"
          ? original.map((block) => (block.id === "b1" ? { ...block, questions: [] } : block))
          : blocks,
      ));
      const response = await postQuiz({ blockId: "b1", answers });
      expect(response.status).toBe(status);
      expect(inserted).toHaveLength(0);
      expect(routeState.recordLearningEvent).not.toHaveBeenCalled();
      expect(routeState.applyQuizProgression).not.toHaveBeenCalled();
      expect(routeState.enqueueLearningProgressJob).not.toHaveBeenCalled();
    }
  });

  it("refuses answers to the quiz as the browser showed it before a rewrite (409), unless already recorded", async () => {
    const { quizDefinitionDigest } = await import("../src/lib/courses/quiz-definition");
    const original = courseFixture.lessons[0].blocks[0].questions;
    // The block was rewritten under the same id and question ids, before
    // either server read: only the browser saw the old quiz.
    const rewritten = original.map((question) => (question.id === "q1" ? { ...question, prompt: "New?", correctId: "b" } : question));
    const rewrittenCourse = {
      ...courseFixture,
      lessons: [{ ...courseFixture.lessons[0], blocks: courseFixture.lessons[0].blocks.map((block) => (block.id === "b1" ? { ...block, questions: rewritten } : block)) }],
    };
    const answers = [{ kind: "single" as const, questionId: "q1", selectedId: "a" }];
    const oldDigest = quizDefinitionDigest(original as never);
    expect(oldDigest).not.toBe(quizDefinitionDigest(rewritten as never));

    routeState.getCourse.mockResolvedValue(rewrittenCourse);
    routeState.lockLessonForQuiz.mockResolvedValue(lockedLesson(rewrittenCourse.lessons[0].blocks));
    const { inserted } = installDb();
    const stale = await postQuiz({ blockId: "b1", answers, quizDigest: oldDigest });
    expect(stale.status).toBe(409);
    expect(await stale.json()).toMatchObject({ code: "quiz_changed" });
    expect(inserted).toHaveLength(0);
    expect(routeState.recordLearningEvent).not.toHaveBeenCalled();
    expect(routeState.applyQuizProgression).not.toHaveBeenCalled();

    // Question ids that are gone now read as a changed quiz, not a bad request.
    const gone = await postQuiz({ blockId: "b1", answers: [{ kind: "single", questionId: "q_old", selectedId: "a" }], quizDigest: oldDigest });
    expect(gone.status).toBe(409);

    // The same submission recorded before the rewrite replays its result.
    installDb({ existingAttempt: { id: "qa_before", answers, score: 1, total: 2 } });
    const replay = await postQuiz({ blockId: "b1", answers, quizDigest: oldDigest });
    expect(replay.status).toBe(200);
    expect(await replay.json()).toMatchObject({ attemptId: "qa_before", deduplicated: true });

    // The quiz as it is now is graded against itself.
    const fresh = installDb({ attemptedBlockIds: ["b1"] });
    const current = await postQuiz({
      blockId: "b1",
      submissionId: "00000000-0000-4000-8000-000000000002",
      answers: [{ kind: "single", questionId: "q1", selectedId: "b" }],
      quizDigest: quizDefinitionDigest(rewritten as never),
    });
    expect(current.status).toBe(200);
    expect(await current.json()).toMatchObject({ score: 1, total: 2 });
    expect(fresh.inserted).toHaveLength(1);
  });

  it("refuses a preview lesson's quiz with 409 and writes nothing", async () => {
    const { tx, inserted } = installDb({ attemptedBlockIds: ["b1", "b2"] });
    routeState.lockLessonForQuiz.mockResolvedValue(lockedLesson(courseFixture.lessons[0].blocks, { status: "generating" }));

    const response = await postQuiz({ blockId: "b1", answers: [{ kind: "single", questionId: "q1", selectedId: "a" }] });

    expect(response.status).toBe(409);
    expect(await response.json()).toMatchObject({ code: "lesson_generating" });
    expect(routeState.lockLessonForQuiz).toHaveBeenCalledWith(tx, { courseId: "c1", lessonId: "l1", ownerId: "u1" });
    expect(inserted).toHaveLength(0);
    expect(routeState.recordLearningEvent).not.toHaveBeenCalled();
    expect(routeState.markLessonProgress).not.toHaveBeenCalled();
    expect(routeState.applyQuizProgression).not.toHaveBeenCalled();
  });

  it("judges completion from the lesson as locked, not the snapshot it graded against", async () => {
    // Graded against a one-quiz snapshot; the published lesson now has b1 and b2.
    const b1 = courseFixture.lessons[0].blocks[0];
    const b2 = courseFixture.lessons[0].blocks[1];
    routeState.getCourse.mockResolvedValue({ ...courseFixture, lessons: [{ ...courseFixture.lessons[0], blocks: [b1] }] });
    routeState.lockLessonForQuiz.mockResolvedValue(lockedLesson([b1, b2]));
    installDb({ attemptedBlockIds: ["b1"] });

    const answers = [{ kind: "single", questionId: "q1", selectedId: "a" }];
    expect((await postQuiz({ blockId: "b1", answers })).status).toBe(200);
    expect(routeState.markLessonProgress).not.toHaveBeenCalled();
    expect(routeState.enqueueLearningProgressJob).not.toHaveBeenCalled();
    expect(routeState.enqueueExtractorJob).not.toHaveBeenCalled();
    expect(routeState.applyQuizProgression.mock.calls[0]?.[1]).toMatchObject({ lessonCompleted: false });

    // A lesson the locked row shows completed already earns no second completion.
    vi.clearAllMocks();
    routeState.getCourse.mockResolvedValue(courseFixture);
    routeState.lockCourse.mockResolvedValue(true);
    routeState.lockLessonForQuiz.mockResolvedValue(lockedLesson([b1, b2], { progress: "completed", role: "remediation" }));
    installDb({ attemptedBlockIds: ["b1", "b2"] });
    expect((await postQuiz({ blockId: "b1", answers })).status).toBe(200);
    expect(routeState.applyQuizProgression.mock.calls[0]?.[1]).toMatchObject({ lessonCompleted: false, lessonRole: "remediation" });
  });

  it("replays a recorded submission whose block was since removed or made another kind", async () => {
    const answers = [{ kind: "single" as const, questionId: "q1", selectedId: "a" }];
    const recorded = { id: "qa_before", answers, score: 1, total: 2 };
    const asText = {
      ...courseFixture,
      lessons: [{ ...courseFixture.lessons[0], blocks: courseFixture.lessons[0].blocks.map((block) => (block.id === "b1" ? { id: "b1", type: "text", content: "Now prose." } : block)) }],
    };
    const without = { ...courseFixture, lessons: [{ ...courseFixture.lessons[0], blocks: courseFixture.lessons[0].blocks.filter((block) => block.id !== "b1") }] };
    for (const course of [asText, without]) {
      routeState.getCourse.mockResolvedValue(course);
      const { transaction, inserted } = installDb({ existingAttempt: recorded });
      const replay = await postQuiz({ blockId: "b1", answers });
      expect(replay.status).toBe(200);
      expect(await replay.json()).toMatchObject({ attemptId: "qa_before", deduplicated: true });
      expect(transaction).not.toHaveBeenCalled();
      expect(inserted).toHaveLength(0);

      installDb({ existingAttempt: recorded });
      const other = await postQuiz({ blockId: "b1", answers: [{ kind: "single", questionId: "q1", selectedId: "b" }] });
      expect(other.status).toBe(409);
      expect(await other.json()).toMatchObject({ code: "idempotency_conflict" });

      installDb();
      expect((await postQuiz({ blockId: "b1", answers })).status).toBe(404);
    }

    // Made another kind between the first read and the locked one.
    routeState.getCourse.mockResolvedValue(courseFixture);
    routeState.lockLessonForQuiz.mockResolvedValue(lockedLesson(asText.lessons[0].blocks));
    installDb({ existingAttempt: recorded });
    const raced = await postQuiz({ blockId: "b1", answers });
    expect(raced.status).toBe(200);
    expect(await raced.json()).toMatchObject({ attemptId: "qa_before", deduplicated: true });
    expect(routeState.recordLearningEvent).not.toHaveBeenCalled();
  });

  it("rejects an unknown block with 404 and never opens a transaction", async () => {
    const { transaction } = installDb();

    const response = await postQuiz({ blockId: "nope", answers: [] });

    expect(response.status).toBe(404);
    expect(transaction).not.toHaveBeenCalled();
    expect(routeState.recordLearningEvent).not.toHaveBeenCalled();
  });

  it("rejects unknown or duplicate questions with 400 before writing", async () => {
    const { transaction } = installDb();

    const unknown = await postQuiz({
      blockId: "b1",
      answers: [{ kind: "single", questionId: "zz", selectedId: "a" }],
    });
    expect(unknown.status).toBe(400);

    const duplicate = await postQuiz({
      blockId: "b1",
      answers: [
        { kind: "single", questionId: "q1", selectedId: "a" },
        { kind: "single", questionId: "q1", selectedId: "b" },
      ],
    });
    expect(duplicate.status).toBe(400);
    expect(transaction).not.toHaveBeenCalled();
    expect(routeState.recordLearningEvent).not.toHaveBeenCalled();
  });

  it("fails the whole submission when evidence recording fails (no swallowed writes)", async () => {
    installDb({ attemptedBlockIds: ["b1", "b2"] });
    routeState.recordLearningEvent.mockRejectedValue(new Error("evidence write failed"));

    const response = await postQuiz({
      blockId: "b1",
      answers: [{ kind: "single", questionId: "q1", selectedId: "a" }],
    });

    expect(response.status).toBe(500);
    expect(await response.json()).toEqual({ error: "Failed to save quiz attempt.", code: "internal_error" });
    expect(routeState.markLessonProgress).not.toHaveBeenCalled();
    expect(routeState.enqueueLearningProgressJob).not.toHaveBeenCalled();
    expect(routeState.enqueueExtractorJob).not.toHaveBeenCalled();
  });

  it("fails the whole submission when transactional extractor enqueue fails", async () => {
    const { tx } = installDb({ attemptedBlockIds: ["b1", "b2"] });
    routeState.enqueueExtractorJob.mockRejectedValue(new Error("extractor enqueue failed"));

    const response = await postQuiz({
      blockId: "b1",
      answers: [{ kind: "single", questionId: "q1", selectedId: "a" }],
    });

    expect(response.status).toBe(500);
    expect(await response.json()).toEqual({ error: "Failed to save quiz attempt.", code: "internal_error" });
    expect(routeState.enqueueExtractorJob).toHaveBeenCalledWith(
      { ownerId: "u1", courseId: "c1", lessonId: "l1", graphId: "g1" },
      tx,
    );
  });

  it("returns the original result without writing evidence for a repeated submission", async () => {
    const answers = [{ kind: "single" as const, questionId: "q1", selectedId: "a" }];
    installDb({
      existingAttempt: { id: "qa_original", answers, score: 1, total: 2 },
    });

    const response = await postQuiz({ blockId: "b1", answers });

    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({
      ok: true,
      attemptId: "qa_original",
      score: 1,
      total: 2,
      deduplicated: true,
      rewards: { xpAwarded: 0, totalXp: 16 },
    });
    expect(routeState.recordLearningEvent).not.toHaveBeenCalled();
    expect(routeState.markLessonProgress).not.toHaveBeenCalled();
    expect(routeState.enqueueLearningProgressJob).not.toHaveBeenCalled();
    expect(routeState.enqueueExtractorJob).not.toHaveBeenCalled();
    expect(routeState.currentRewardSnapshot).toHaveBeenCalled();
  });

  it("rejects reuse of a submission id with different answers", async () => {
    installDb({
      existingAttempt: {
        id: "qa_original",
        answers: [{ kind: "single", questionId: "q1", selectedId: "b" }],
        score: 0,
        total: 2,
      },
    });

    const response = await postQuiz({
      blockId: "b1",
      answers: [{ kind: "single", questionId: "q1", selectedId: "a" }],
    });

    expect(response.status).toBe(409);
    expect(await response.json()).toMatchObject({ code: "idempotency_conflict" });
    expect(routeState.recordLearningEvent).not.toHaveBeenCalled();
  });

  it("commits lesson completion and downstream jobs but defers course completion until mastery is decided", async () => {
    const { tx } = installDb({ attemptedBlockIds: ["b1", "b2"] });

    const response = await postQuiz({
      blockId: "b2",
      answers: [{ kind: "single", questionId: "q3", selectedId: "x" }],
    });

    expect(response.status).toBe(200);
    expect(routeState.markLessonProgress).toHaveBeenCalledWith("c1", "l1", "u1", "completed", tx);
    const completionEvent = routeState.recordLearningEvent.mock.calls.find(([event]) => event.type === "lesson.completed");
    expect(completionEvent?.[0]).toMatchObject({ lessonId: "l1", id: "lesson_completed_l1" });
    expect(completionEvent?.[1]).toBe(tx);
    expect(routeState.enqueueLearningProgressJob).toHaveBeenCalledWith(
      { ownerId: "u1", courseId: "c1", lessonId: "l1", graphId: "g1" },
      tx,
    );
    expect(routeState.enqueueExtractorJob).toHaveBeenCalledWith(
      { ownerId: "u1", courseId: "c1", lessonId: "l1", graphId: "g1" },
      tx,
    );
    const courseCompletionEvent = routeState.recordLearningEvent.mock.calls.find(([event]) => event.type === "course.completed");
    expect(courseCompletionEvent).toBeUndefined();
    expect(routeState.applyQuizProgression).toHaveBeenCalledWith(
      tx,
      expect.objectContaining({ ownerId: "u1", lessonCompleted: true, timeZone: "UTC" }),
    );
    expect(routeState.applyQuizProgression.mock.calls[0]?.[1]).not.toHaveProperty("courseCompleted");
  });

  it("does not complete the lesson on an answer to a quiz since rewritten under the same block id", async () => {
    const { quizDefinitionDigest } = await import("../src/lib/courses/quiz-definition");
    const b1 = courseFixture.lessons[0].blocks[0].questions;
    const answerB2 = { blockId: "b2", answers: [{ kind: "single", questionId: "q3", selectedId: "x" }] };

    // b1 was answered as another quiz before it was rewritten.
    const { inserted } = installDb({ attempted: [{ blockId: "b1", quizDigest: "an_old_definition" }, { blockId: "b2", quizDigest: null }] });
    expect((await postQuiz(answerB2)).status).toBe(200);
    expect(inserted[0]).toMatchObject({ blockId: "b2", quizDigest: quizDefinitionDigest(courseFixture.lessons[0].blocks[1].questions as never) });
    expect(routeState.markLessonProgress).not.toHaveBeenCalled();
    expect(routeState.enqueueLearningProgressJob).not.toHaveBeenCalled();
    expect(routeState.enqueueExtractorJob).not.toHaveBeenCalled();

    // Answered as it is now: complete.
    vi.clearAllMocks();
    installDb({
      attempted: [{ blockId: "b1", quizDigest: quizDefinitionDigest(b1 as never) }, { blockId: "b2", quizDigest: null }],
    });
    expect((await postQuiz({ ...answerB2, submissionId: "00000000-0000-4000-8000-000000000003" })).status).toBe(200);
    expect(routeState.enqueueLearningProgressJob).toHaveBeenCalled();
  });
});

describe("recordLearningEvent transactional contract", () => {
  beforeEach(() => {
    vi.resetAllMocks();
    routeState.hasDatabaseUrl.mockReturnValue(true);
  });

  it("swallows errors on the best-effort path but propagates them inside a transaction", async () => {
    vi.resetModules();
    vi.doUnmock("@/lib/learning-events/store");
    const { recordLearningEvent } = await import("../src/lib/learning-events/store");
    const consoleError = vi.spyOn(console, "error").mockImplementation(() => {});

    const failingInsert = {
      insert: () => ({
        values: () => ({
          onConflictDoNothing: () => Promise.reject(new Error("insert failed")),
        }),
      }),
    };
    const event = {
      type: "lesson.completed" as const,
      ownerId: "u1",
      courseId: "c1",
      lessonId: "l1",
    };

    // Best-effort path (no handle): swallowed and logged.
    routeState.getDb.mockReturnValue(failingInsert);
    await expect(recordLearningEvent(event)).resolves.toBeUndefined();
    expect(consoleError).toHaveBeenCalled();

    // Transactional path: the caller must see the failure.
    await expect(
      recordLearningEvent(event, failingInsert as unknown as Parameters<typeof recordLearningEvent>[1]),
    ).rejects.toThrow("insert failed");
  });
});
