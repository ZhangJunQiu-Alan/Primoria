import { createHash } from "node:crypto";

import { and, asc, eq, inArray, sql } from "drizzle-orm";

import { plannedBundleLessons } from "../ai/deepagent/course-generator";
import { enqueueLessonGenerationJob } from "../courses/lesson-generation-jobs";
import { materialGroundingKey } from "../courses/lesson-grounding";
import { insertPlannedLesson, raiseCourseVersion } from "../courses/store";
import type { Lesson } from "../courses/types";
import type { DbOrTx } from "../db/client";
import { courses, lessonGenerationJobs, lessons } from "../db/schema";
import { buildConceptFrontierOutline } from "../knowledge-graph/concept-frontier";
import type { TopicGraph } from "../knowledge-graph/topic-graph";
import { listConceptMasteryByOwner } from "../mastery/owner-store";
import type { MaterialGraphRecord } from "./material-graph-store";

type GroundingSources = Pick<MaterialGraphRecord, "graph" | "conceptSources">;

// Keeps courses built on a subject-folder graph consistent with it after every
// re-assembly (docs/product/subject-folders.md §4.3). Folder topic ids are
// per lecture, so a concept's topic changes when the first lecture teaching
// it changes (reorder, delete, role change): each lesson's topic anchor
// follows its first concept. A lesson not generated yet whose concepts all
// left the graph (or, anchored by its topic alone, whose topic left) can
// never be generated (its topic or sources are gone): it is
// removed whatever its job is doing (partial preview blocks included; a
// worker still running it is stopped by its lease fence, its job removed
// with it). Generated lessons always stay.

export type LessonAnchor = { id: string; topicId: string | null; conceptIds: string[]; status: string };

export function reconcileFolderLessons(
  lessonAnchors: LessonAnchor[],
  graph: TopicGraph,
): { reanchor: { id: string; topicId: string }[]; remove: string[] } {
  const topicOf = new Map<string, string>();
  for (const topic of graph.topics) for (const concept of topic.conceptIds) topicOf.set(concept.conceptId, topic.topicId);
  const topicIds = new Set(graph.topics.map((topic) => topic.topicId));
  const reanchor: { id: string; topicId: string }[] = [];
  const remove: string[] = [];
  for (const lesson of lessonAnchors) {
    if (lesson.conceptIds.length === 0) {
      // A lesson anchored by its topic alone (a remediation lesson, older
      // outlines) goes with its topic.
      if (lesson.status !== "generated" && !(lesson.topicId && topicIds.has(lesson.topicId))) remove.push(lesson.id);
      continue;
    }
    const present = lesson.conceptIds.filter((id) => topicOf.has(id));
    if (present.length === 0) {
      if (lesson.status !== "generated") remove.push(lesson.id);
      continue;
    }
    const topicId = topicOf.get(present[0])!;
    if (topicId !== lesson.topicId) reanchor.push({ id: lesson.id, topicId });
  }
  return { reanchor, remove };
}

const syncLessonId = (courseId: string, conceptIds: string[]) =>
  `lsn_${createHash("sha256").update(`${courseId}:${conceptIds.join(",")}`).digest("hex").slice(0, 20)}`;

/** Pure: planned lessons for graph concepts no lesson covers (mastered ones
 * skipped). New concepts are split by the gap they belong to — before the
 * first existing lesson that teaches a later concept, or at the end — and
 * each gap is grouped into lessons of 2–3 by the normal concept frontier, so
 * one new lesson never mixes concepts from two places in the course. Ids are
 * deterministic per course and concept set, so a repeated sync inserts
 * nothing twice. */
export function planFolderCourseAdditions(input: {
  courseId: string;
  lessons: Pick<Lesson, "sortKey" | "conceptIds">[];
  graph: TopicGraph;
  mastered: ReadonlySet<string>;
  language: string | null;
  now: number;
}): Lesson[] {
  const order = new Map<string, number>();
  for (const topic of input.graph.topics) for (const concept of topic.conceptIds) order.set(concept.conceptId, order.size);
  const covered = input.lessons.flatMap((lesson) => lesson.conceptIds ?? []);
  const frontier = (skip: Iterable<string>) =>
    buildConceptFrontierOutline({ graph: input.graph, startTopicId: null, targetConceptId: null, masteredConceptIds: new Set(skip) });
  const remaining = frontier([...input.mastered, ...covered]).flatMap((bundle) => bundle.conceptIds);
  if (remaining.length === 0) return [];

  const firstIndex = (conceptIds: string[] | undefined) =>
    Math.min(...(conceptIds ?? []).map((id) => order.get(id) ?? Number.POSITIVE_INFINITY));
  const existing = [...input.lessons].sort((a, b) => a.sortKey - b.sortKey);
  const gaps = new Map<number, string[]>();
  for (const conceptId of remaining) {
    const index = order.get(conceptId)!;
    // Lessons whose concepts all left the graph are not anchors.
    const next = existing.findIndex((entry) => {
      const entryIndex = firstIndex(entry.conceptIds);
      return Number.isFinite(entryIndex) && entryIndex > index;
    });
    gaps.set(next, [...(gaps.get(next) ?? []), conceptId]);
  }

  const out: Lesson[] = [];
  for (const [next, conceptIds] of gaps) {
    const inGap = new Set(conceptIds);
    const group = plannedBundleLessons(frontier([...order.keys()].filter((id) => !inGap.has(id))), input.language, input.now);
    group.forEach((lesson, i) => {
      let sortKey: number;
      if (next === -1) {
        sortKey = (existing[existing.length - 1]?.sortKey ?? 0) + i + 1;
      } else {
        const hi = existing[next].sortKey;
        const lo = next > 0 ? existing[next - 1].sortKey : hi - 1;
        sortKey = lo + ((hi - lo) * (i + 1)) / (group.length + 1);
      }
      out.push({ ...lesson, id: syncLessonId(input.courseId, lesson.conceptIds ?? []), sortKey });
    });
  }
  return out.sort((a, b) => a.sortKey - b.sortKey);
}


const ACTIVE_JOB = new Set(["queued", "running"]);

/** Reconcile the owner's courses on this graph (an empty graph: the folder has
 * no lecture left). Runs inside the folder's graph-lock transaction and locks
 * the courses first (see lockCourse). A course left without lessons is
 * refilled from the current graph, or removed when the folder has nothing
 * left to teach. A course whose generation was removed, with no generated
 * lesson and no other active job, starts again from its first lesson.
 * With `grounding` (the graph before and after a rebuild), a lesson being
 * generated whose grounding changed loses the preview written from the old
 * sources (its worker's next publication is refused, see lesson-grounding.ts).
 * Returns the ids of the courses that remain. */
export async function reconcileFolderCourses(
  db: DbOrTx,
  ownerId: string,
  graph: TopicGraph,
  grounding?: { previous: GroundingSources | null; current: GroundingSources },
): Promise<{ reanchored: number; removed: number; restarted: number; remaining: string[] }> {
  const courseRows = await db
    .select({ id: courses.id, language: courses.language })
    .from(courses)
    .where(and(eq(courses.ownerId, ownerId), eq(courses.graphId, graph.graphId)))
    .orderBy(asc(courses.id))
    .for("update");
  if (courseRows.length === 0) return { reanchored: 0, removed: 0, restarted: 0, remaining: [] };
  const rows = await db
    .select({
      id: lessons.id,
      courseId: lessons.courseId,
      topicId: lessons.topicId,
      conceptIds: lessons.conceptIds,
      status: lessons.status,
      sortKey: lessons.sortKey,
      jobStatus: lessonGenerationJobs.status,
    })
    .from(lessons)
    .leftJoin(lessonGenerationJobs, eq(lessonGenerationJobs.lessonId, lessons.id))
    .where(and(eq(lessons.ownerId, ownerId), inArray(lessons.courseId, courseRows.map((row) => row.id))));
  const anchors = rows.map((row) => ({ ...row, conceptIds: row.conceptIds ?? [] }));
  const plan = reconcileFolderLessons(anchors, graph);
  const now = new Date();
  for (const { id, topicId } of plan.reanchor) {
    await db.update(lessons).set({ topicId, version: sql`${lessons.version} + 1`, updatedAt: now }).where(and(eq(lessons.ownerId, ownerId), eq(lessons.id, id)));
  }
  if (plan.remove.length > 0) {
    // Their jobs and checkpoints go with them (cascade): a worker holding one
    // finds its fence gone and writes nothing more.
    const gone = await db
      .delete(lessons)
      .where(and(eq(lessons.ownerId, ownerId), inArray(lessons.id, plan.remove), sql`${lessons.status} <> 'generated'`))
      .returning({ courseId: lessons.courseId });
    for (const courseId of new Set(gone.map((row) => row.courseId))) await raiseCourseVersion(db, courseId);
  }

  const removed = new Set(plan.remove);
  if (grounding) {
    const reanchoredTo = new Map(plan.reanchor.map(({ id, topicId }) => [id, topicId]));
    const regrounded = anchors
      .filter((row) => row.status === "generating" && !removed.has(row.id))
      .filter((row) => !grounding.previous
        || materialGroundingKey(grounding.previous, row) !== materialGroundingKey(grounding.current, { ...row, topicId: reanchoredTo.get(row.id) ?? row.topicId }))
      .map((row) => row.id);
    if (regrounded.length > 0) {
      await db
        .update(lessons)
        .set({ blocks: null, version: sql`${lessons.version} + 1`, updatedAt: now })
        .where(and(eq(lessons.ownerId, ownerId), inArray(lessons.id, regrounded), eq(lessons.status, "generating")));
    }
  }
  const lostWork = new Set(anchors.filter((row) => removed.has(row.id) && ACTIVE_JOB.has(row.jobStatus ?? "")).map((row) => row.courseId));
  let restarted = 0;
  const remaining: string[] = [];
  for (const course of courseRows) {
    let left: { id: string; status: string; sortKey: number; jobStatus: string | null }[] = anchors.filter(
      (row) => row.courseId === course.id && !removed.has(row.id),
    );
    if (left.length === 0) {
      if (graph.topics.length === 0) {
        await db.delete(courses).where(and(eq(courses.ownerId, ownerId), eq(courses.id, course.id)));
        continue;
      }
      left = await refillCourse(db, ownerId, course, graph);
    }
    remaining.push(course.id);
    if (!lostWork.has(course.id)) continue;
    const started = left.some((row) => row.status !== "planned" || ACTIVE_JOB.has(row.jobStatus ?? ""));
    const [first] = [...left].sort((a, b) => a.sortKey - b.sortKey);
    if (started || !first) continue;
    await enqueueLessonGenerationJob({ ownerId, courseId: course.id, lessonId: first.id }, db);
    restarted += 1;
  }
  return { reanchored: plan.reanchor.length, removed: removed.size, restarted, remaining };
}

/** A course whose every lesson left the graph gets the current graph's
 * outline under its own id: the learner's unmastered concepts, or every
 * concept when all are mastered (as a new outline would). */
async function refillCourse(
  db: DbOrTx,
  ownerId: string,
  course: { id: string; language: string | null },
  graph: TopicGraph,
): Promise<{ id: string; status: string; sortKey: number; jobStatus: string | null }[]> {
  const mastered = new Set(
    (await listConceptMasteryByOwner(ownerId, graph.graphId, db)).filter((row) => row.status === "mastered").map((row) => row.conceptId),
  );
  const plan = (skip: Set<string>) =>
    planFolderCourseAdditions({ courseId: course.id, lessons: [], graph, mastered: skip, language: course.language, now: Date.now() });
  const additions = plan(mastered).length > 0 ? plan(mastered) : plan(new Set());
  for (const lesson of additions) {
    await insertPlannedLesson(
      {
        id: lesson.id,
        courseId: course.id,
        ownerId,
        topicId: lesson.topicId ?? null,
        title: lesson.title,
        description: lesson.description,
        role: "new",
        sortKey: lesson.sortKey,
        conceptIds: lesson.conceptIds ?? [],
      },
      db,
    );
  }
  return additions.map((lesson) => ({ id: lesson.id, status: "planned", sortKey: lesson.sortKey, jobStatus: null }));
}
