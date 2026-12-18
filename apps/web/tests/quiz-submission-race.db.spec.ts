import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { and, eq } from "drizzle-orm";
import { getDb } from "@/lib/db/client";
import { courses, extractorJobs, learningEvents, learningProgressJobs, lessons, quizAttempts, users, xpAwards } from "@/lib/db/schema";
import { DEFAULT_TOPIC_GRAPH_ID } from "@/lib/knowledge-graph/topic-graph";
import { resetTestDb, setupTestDb, teardownTestDb, TEST_DB_AVAILABLE } from "./helpers/test-db";

const auth = vi.hoisted(() => ({ userId: "" }));
vi.mock("@/lib/auth/guard", () => ({
  requireConfiguredAuthUser: async () => ({ denied: null, user: { id: auth.userId } }),
}));

const run = process.env.RUN_QUIZ_DB === "1" && TEST_DB_AVAILABLE;
const suite = run ? describe : describe.skip;

const quizA = { id: "quiz_a", type: "quiz", title: "A", questions: [{ id: "qa1", kind: "single", question: "A?", options: [{ id: "x", text: "x" }, { id: "y", text: "y" }], correctId: "x", explanation: "" }] };
const quizB = { id: "quiz_b", type: "quiz", title: "B", questions: [{ id: "qb1", kind: "truefalse", question: "B?", correct: true, explanation: "" }] };

async function seed(status: "generated" | "generating") {
  const suffix = randomUUID();
  const now = new Date();
  const ownerId = `quiz_owner_${suffix}`;
  const courseId = `quiz_course_${suffix}`;
  const lessonId = `quiz_lesson_${suffix}`;
  await getDb().insert(users).values({ id: ownerId });
  await getDb().insert(courses).values({
    id: courseId,
    ownerId,
    title: "Quiz race",
    topic: "Quiz race",
    summary: "Quiz race",
    estimatedMinutes: 20,
    graphId: DEFAULT_TOPIC_GRAPH_ID,
    language: "en",
    version: 1,
    createdAt: now,
    updatedAt: now,
  });
  await getDb().insert(lessons).values({
    id: lessonId,
    courseId,
    ownerId,
    title: "Two quizzes",
    description: "",
    role: "new",
    progress: "not_started",
    status,
    sortKey: 1,
    blocks: [quizA, quizB],
    version: 1,
    createdAt: now,
    updatedAt: now,
  });
  auth.userId = ownerId;
  return { ownerId, courseId, lessonId };
}

async function submit(courseId: string, blockId: string, answers: unknown[]) {
  const { POST } = await import("../src/app/api/courses/[id]/quiz/route");
  return POST(
    new Request(`http://localhost/api/courses/${courseId}/quiz`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ blockId, submissionId: randomUUID(), answers }),
    }),
    { params: Promise.resolve({ id: courseId }) },
  );
}

suite("quiz submission database contract", () => {
  let sql: Awaited<ReturnType<typeof setupTestDb>>;

  beforeAll(async () => {
    sql = await setupTestDb();
  });

  beforeEach(async () => {
    await resetTestDb(sql);
  });

  afterAll(async () => {
    await resetTestDb(sql);
    await teardownTestDb(sql);
  });

  it("completes the lesson exactly once when its two quizzes are submitted at the same moment", async () => {
    const { courseId, lessonId } = await seed("generated");

    // Hold attempt inserts until both submissions are in flight, then let them
    // race: without serialization each sees only its own attempt.
    const holder = await sql.reserve();
    await holder`begin`;
    await holder`lock table quiz_attempts in share mode`;
    const a = submit(courseId, "quiz_a", [{ kind: "single", questionId: "qa1", selectedId: "x" }]);
    const b = submit(courseId, "quiz_b", [{ kind: "truefalse", questionId: "qb1", selected: true }]);
    const deadline = Date.now() + 10_000;
    for (;;) {
      const [row] = await sql`select count(*)::int as n from pg_locks where not granted`;
      if (row.n >= 2) break;
      if (Date.now() > deadline) throw new Error("submissions never reached the attempt insert");
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    await holder`commit`;
    holder.release();

    const responses = await Promise.all([a, b]);
    expect(responses.map((response) => response.status)).toEqual([200, 200]);

    const [lesson] = await getDb().select({ progress: lessons.progress }).from(lessons).where(eq(lessons.id, lessonId));
    expect(lesson.progress).toBe("completed");
    const completions = await getDb().select().from(learningEvents)
      .where(and(eq(learningEvents.lessonId, lessonId), eq(learningEvents.type, "lesson.completed")));
    expect(completions).toHaveLength(1);
    expect(await getDb().select().from(learningProgressJobs).where(eq(learningProgressJobs.lessonId, lessonId))).toHaveLength(1);
    expect(await getDb().select().from(extractorJobs).where(eq(extractorJobs.lessonId, lessonId))).toHaveLength(1);
    const lessonXp = await getDb().select().from(xpAwards)
      .where(and(eq(xpAwards.ruleCode, "lesson_completed"), eq(xpAwards.dedupeKey, lessonId)));
    expect(lessonXp).toHaveLength(1);
  });

  it("takes no attempt for a lesson that is still a preview", async () => {
    const { courseId, lessonId } = await seed("generating");

    const response = await submit(courseId, "quiz_a", [{ kind: "single", questionId: "qa1", selectedId: "x" }]);

    expect(response.status).toBe(409);
    expect(await response.json()).toMatchObject({ code: "lesson_generating" });
    expect(await getDb().select().from(quizAttempts).where(eq(quizAttempts.lessonId, lessonId))).toHaveLength(0);
    expect(await getDb().select().from(learningEvents).where(eq(learningEvents.lessonId, lessonId))).toHaveLength(0);
  });
});
