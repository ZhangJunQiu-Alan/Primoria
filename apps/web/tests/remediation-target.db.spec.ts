import { randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { getDb } from "@/lib/db/client";
import { courses, generatedTopicGraphs, lessons, users } from "@/lib/db/schema";
import { GENERATED_GRAPH_PREFIX } from "@/lib/knowledge-graph/generated-graph";
import { resolveRemediationTarget } from "@/lib/courses/course-topic";
import { insertPlannedLesson, lockCourse, remediationSortKey } from "@/lib/courses/store";
import { resetTestDb, setupTestDb, teardownTestDb, TEST_DB_AVAILABLE } from "./helpers/test-db";

// The acceptance route resolves a remediation inside its course-locked
// transaction. Every read must use that transaction: on a one-connection pool
// a read through the pool waits for the connection the transaction holds.
process.env.DATABASE_POOL_MAX = "1";

const run = process.env.RUN_REMEDIATION_DB === "1" && TEST_DB_AVAILABLE;
const suite = run ? describe : describe.skip;

const concept = (conceptId: string, defaultOrder: number) => ({ conceptId, name: conceptId, nameZh: null, defaultOrder });
const topic = (topicId: string, conceptIds: string[], defaultOrder: number) => ({
  topicId,
  name: topicId,
  nameZh: null,
  defaultOrder,
  conceptIds: conceptIds.map((id, index) => concept(id, index + 1)),
  successors: [],
  prereqTopics: [],
  isRoot: defaultOrder === 1,
});

suite("remediation target database contract", () => {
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

  it("resolves a generated-graph course's remediation through the transaction on a one-connection pool", async () => {
    const suffix = randomUUID();
    const ownerId = `rem_owner_${suffix}`;
    const courseId = `rem_course_${suffix}`;
    const graphId = `${GENERATED_GRAPH_PREFIX}rem_${suffix.slice(0, 8)}`;
    const now = new Date();
    await getDb().insert(users).values({ id: ownerId });
    await getDb().insert(generatedTopicGraphs).values({
      graphId,
      topicKey: `rem_${suffix}`,
      topic: "Waves",
      subject: "Physics",
      language: "en",
      graph: { graphId, subject: "Physics", topics: [topic("t_a", ["c_x", "c_y"], 1), topic("t_b", ["c_z"], 2)], conceptEdges: [] },
    });
    await getDb().insert(courses).values({
      id: courseId, ownerId, title: "Waves", topic: "Waves", summary: "Waves", estimatedMinutes: 20,
      graphId, language: "en", version: 1, createdAt: now, updatedAt: now,
    });

    const resolve = (conceptId: string | null, topicId: string | null) => getDb().transaction((tx) =>
      resolveRemediationTarget(tx, { courseId, ownerId, topicId, conceptId }));
    const withinFiveSeconds = <T>(work: Promise<T>) => Promise.race([
      work,
      new Promise<never>((_, reject) => setTimeout(() => reject(new Error("the transaction waited for a second pool connection")), 5_000)),
    ]);

    expect(await withinFiveSeconds(resolve("c_z", "t_a"))).toEqual({ topicId: "t_b", conceptIds: ["c_z"] });
    expect(await withinFiveSeconds(resolve(null, "t_a"))).toEqual({ topicId: "t_a", conceptIds: [] });
    expect(await withinFiveSeconds(resolve("c_gone", "t_a"))).toBeNull();
  }, 30_000);

  it("places a remediation by the course as it is now, never on another lesson's key", async () => {
    const suffix = randomUUID();
    const ownerId = `rem_owner_${suffix}`;
    const courseId = `rem_course_${suffix}`;
    const now = new Date();
    await getDb().insert(users).values({ id: ownerId });
    await getDb().insert(courses).values({
      id: courseId, ownerId, title: "Waves", topic: "Waves", summary: "Waves", estimatedMinutes: 20,
      graphId: "mat_rem", language: "en", version: 1, createdAt: now, updatedAt: now,
    });
    const lesson = (id: string, sortKey: number) => insertPlannedLesson({ id, courseId, ownerId, topicId: null, title: id, role: "new", sortKey });
    const place = (afterLessonId: string | null) => getDb().transaction(async (tx) => {
      expect(await lockCourse(tx, courseId, ownerId, "update")).toBe(true);
      return remediationSortKey(tx, { courseId, ownerId, afterLessonId });
    });
    const order = async () =>
      (await getDb().select({ id: lessons.id, sortKey: lessons.sortKey }).from(lessons).where(eq(lessons.courseId, courseId)))
        .sort((a, b) => a.sortKey - b.sortKey);

    await lesson("a", 1);
    await lesson("b", 2);
    // The decision proposed 1.5 after a; a sync then put a new lesson there.
    expect(await place("a")).toBe(1.5);
    await lesson("synced", 1.5);
    const key = await place("a");
    expect(key).toBe(1.25);
    await lesson("rem", key);
    expect((await order()).map((row) => row.id)).toEqual(["a", "rem", "synced", "b"]);
    expect(new Set((await order()).map((row) => row.sortKey)).size).toBe(4);

    // After the last lesson, behind one a sync appended; or with the
    // triggering lesson gone, at the end.
    expect(await place("b")).toBe(3);
    expect(await place("missing")).toBe(3);

    // No distinct midpoint left (or two lessons on one key): renumbered first,
    // order kept.
    await getDb().update(lessons).set({ sortKey: 1 + Number.EPSILON }).where(eq(lessons.id, "rem"));
    await getDb().update(lessons).set({ sortKey: 1 + Number.EPSILON }).where(eq(lessons.id, "synced"));
    const squeezed = await place("a");
    expect((await order()).map((row) => [row.id, row.sortKey])).toEqual([["a", 1], ["rem", 2], ["synced", 3], ["b", 4]]);
    expect(squeezed).toBe(1.5);
  }, 30_000);
});
