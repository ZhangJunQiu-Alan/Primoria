import { isDeepStrictEqual } from "node:util";
import { and, asc, desc, eq, inArray, isNull, notInArray, sql } from "drizzle-orm";
import type { CodeBlock, Course, CourseBlock, MindMapBlock, MindMapNode, CourseSummary, Lesson, LessonProgress, LessonRole, LessonStatus } from "./types";
import { summarizeCourse } from "./types";
import { findCourseCoverUrls } from "./course-cover-lookup";
import { getCurrentUser } from "../auth/session";
import { getDb, hasDatabaseUrl, type DbOrTx } from "../db/client";
import { courses as coursesTable, lessons as lessonsTable } from "../db/schema";
import { upgradeInteractiveBlock } from "../interactive/payload";
import { CourseEditConflictError, CourseResourceNotFoundError } from "./errors";

export async function saveCourse(course: Course, ownerId?: string | null, db?: DbOrTx): Promise<Course> {
  const resolvedOwnerId = await requireOwnerId(ownerId, "save course");
  await saveCourseToDb(course, resolvedOwnerId, db);
  return course;
}

export async function getCourse(id: string, ownerId?: string | null, db: DbOrTx = getDb()): Promise<Course | undefined> {
  const resolvedOwnerId = await resolveOwnerId(ownerId);
  if (!resolvedOwnerId) return undefined;
  return getCourseFromDb(id, resolvedOwnerId, db);
}

/** The newest active Course instance for a subject KG, if one exists. Subject
 * lookup is intentionally non-unique because exact reuse is keyed by scopeKey.
 * Archived courses are historical records and are never returned here. */
export async function getCourseByGraph(ownerId: string | null | undefined, graphId: string): Promise<Course | undefined> {
  const resolvedOwnerId = await resolveOwnerId(ownerId);
  if (!resolvedOwnerId) return undefined;
  const rows = await getDb()
    .select()
    .from(coursesTable)
    .where(and(eq(coursesTable.ownerId, resolvedOwnerId), eq(coursesTable.graphId, graphId), isNull(coursesTable.archivedAt)))
    .orderBy(desc(coursesTable.updatedAt))
    .limit(1);
  const row = rows[0];
  if (!row) return undefined;
  const lessonRows = await getDb().select().from(lessonsTable).where(eq(lessonsTable.courseId, row.id));
  return rowToCourse(row, lessonRows);
}

/** With `lock` (inside a transaction): the course row is held (FOR KEY SHARE,
 * as lockCourse) before its lessons are read, so a deletion waits for the
 * transaction, or has removed it already and none is found. */
export async function getCourseByScopeKey(
  ownerId: string | null | undefined,
  scopeKey: string,
  db: DbOrTx = getDb(),
  lock = false,
): Promise<Course | undefined> {
  const resolvedOwnerId = await resolveOwnerId(ownerId);
  if (!resolvedOwnerId) return undefined;
  const query = db
    .select()
    .from(coursesTable)
    .where(and(eq(coursesTable.ownerId, resolvedOwnerId), eq(coursesTable.scopeKey, scopeKey), isNull(coursesTable.archivedAt)))
    .limit(1);
  const rows = lock ? await query.for("key share") : await query;
  const row = rows[0];
  if (!row) return undefined;
  const lessonRows = await db.select().from(lessonsTable).where(eq(lessonsTable.courseId, row.id));
  return rowToCourse(row, lessonRows);
}

export async function listCourses(ownerId?: string | null, options: { includeArchived?: boolean } = {}): Promise<CourseSummary[]> {
  const resolvedOwnerId = await resolveOwnerId(ownerId);
  if (!resolvedOwnerId) return [];
  return listCourseSummariesFromDb(resolvedOwnerId, options);
}

/** Replace a block with one written from `expected`, the block as it was
 * read: if it changed since (a learner's save landed while the assistant
 * wrote), the replacement would drop that change, so it is refused
 * (CourseEditConflictError "block_changed"); if it is gone (removed meanwhile),
 * CourseResourceNotFoundError "block". */
export async function updateBlock(
  courseId: string,
  blockId: string,
  next: CourseBlock,
  ownerId: string | null | undefined,
  expected: CourseBlock,
): Promise<Course> {
  let courseFound = false;
  const saved = await editCourseLessons(courseId, ownerId, (course) => {
    courseFound = true;
    const lesson = course.lessons.find((candidate) => candidate.blocks?.some((block) => block.id === blockId));
    const current = lesson?.blocks?.find((block) => block.id === blockId);
    if (!lesson?.blocks || !current) return null;
    if (!isDeepStrictEqual(current, expected)) throw new CourseEditConflictError("block_changed");
    const edited = bumpLesson({ ...lesson, blocks: lesson.blocks.map((block) => (block.id === blockId ? next : block)) });
    return course.lessons.map((candidate) => (candidate === lesson ? edited : candidate));
  });
  if (!saved) throw new CourseResourceNotFoundError(courseFound ? "block" : "course");
  return saved;
}

export type LearnerSaveResult<B extends CourseBlock> =
  | { ok: true; block: B; lesson: Lesson }
  | { ok: false; reason: "not_found" }
  // With the lesson as it is now: the editor shows it once the learner takes
  // the latest version.
  | { ok: false; reason: "block_changed" | "stale" | "lesson_generating"; lesson: Lesson };

/** A learner's change to one block (code they saved, a mind map they edited),
 * made from the block as their editor last knew it: written only while the
 * block is still of that type and is what the editor started from, so a save
 * arriving after a later one (theirs, another tab's, or the assistant's) is
 * refused as stale instead of landing over it. A block that already holds
 * the change is a success without a write (a retry of a save that landed).
 * Answers with the block and its lesson as stored, for the reader. */
async function saveLearnerBlock<B extends CourseBlock>(
  courseId: string,
  blockId: string,
  save: {
    type: B["type"];
    holds: (current: B) => boolean;
    startedFrom: (current: B) => boolean;
    apply: (current: B) => B;
    /** When the lesson the editor started from was created: a lesson removed
     * and created again keeps its id and its blocks' ids, and a change made in
     * the old one does not land in (or count as held by) the new one. */
    // The lesson creation the save was made in; null when the reader did not
    // name it (a tab opened before saves named it): refused with the lesson.
    lessonCreatedAt?: number | null;
  },
  ownerId?: string | null,
): Promise<LearnerSaveResult<B>> {
  let result: LearnerSaveResult<B> = { ok: false, reason: "not_found" };
  await editCourseLessons(courseId, ownerId, (course) => {
    const lesson = course.lessons.find((candidate) => candidate.blocks?.some((block) => block.id === blockId));
    const current = lesson?.blocks?.find((block) => block.id === blockId);
    if (!lesson?.blocks || !current) return null;
    // A lesson being written again gets new blocks when it is published.
    if (lesson.status !== "generated") {
      result = { ok: false, reason: "lesson_generating", lesson };
      return null;
    }
    if (save.lessonCreatedAt !== undefined && lesson.createdAt !== save.lessonCreatedAt) {
      result = { ok: false, reason: "stale", lesson };
      return null;
    }
    if (current.type !== save.type) {
      result = { ok: false, reason: "block_changed", lesson };
      return null;
    }
    if (save.holds(current as B)) {
      result = { ok: true, block: current as B, lesson };
      return null;
    }
    if (!save.startedFrom(current as B)) {
      result = { ok: false, reason: "stale", lesson };
      return null;
    }
    const next = save.apply(current as B);
    const saved = bumpLesson({ ...lesson, blocks: lesson.blocks.map((block) => (block.id === blockId ? next : block)) });
    result = { ok: true, block: next, lesson: saved };
    return course.lessons.map((candidate) => (candidate === lesson ? saved : candidate));
  });
  return result;
}

/** Save a learner's code over the source (and language) their editor started
 * from. Backfills originalCode with the AI-generated version on first save. */
export function saveCodeBlockSource(
  courseId: string,
  blockId: string,
  input: { code: string; base: { code: string; language: string }; lessonCreatedAt: number | null },
  ownerId?: string | null,
): Promise<LearnerSaveResult<CodeBlock>> {
  return saveLearnerBlock<CodeBlock>(courseId, blockId, {
    type: "code",
    lessonCreatedAt: input.lessonCreatedAt,
    // A save keeps the block's language: a block in another language does not
    // hold it, even with the same source.
    holds: (current) => current.code === input.code && current.language === input.base.language,
    startedFrom: (current) => current.code === input.base.code && current.language === input.base.language,
    apply: (current) => ({ ...current, code: input.code, originalCode: current.originalCode ?? current.code }),
  }, ownerId);
}

/** Save a learner's mind map over the root their editor last knew the server
 * to hold (`base`); the block keeps its other fields. */
export function saveMindMapRoot(
  courseId: string,
  blockId: string,
  input: { root: MindMapNode; base: unknown },
  ownerId?: string | null,
): Promise<LearnerSaveResult<MindMapBlock>> {
  return saveLearnerBlock<MindMapBlock>(courseId, blockId, {
    type: "mind_map",
    holds: (current) => isDeepStrictEqual(current.root ?? null, input.root),
    startedFrom: (current) => isDeepStrictEqual(current.root ?? null, input.base ?? null),
    apply: (current) => ({ ...current, root: input.root }),
  }, ownerId);
}

/** Insert after the block `afterBlockId` (resolved in the course as it is
 * when the edit applies), or at the end of the last written lesson. */
export async function insertBlock(courseId: string, block: CourseBlock, afterBlockId?: string, ownerId?: string | null): Promise<Course | undefined> {
  return editCourseLessons(courseId, ownerId, (course) => {
    // Only materialized lessons can hold blocks.
    const generated = sortLessons(course.lessons).filter((lesson) => lesson.blocks !== null);
    if (generated.length === 0) return null;
    let target: { lessonId: string; localIndex: number };
    if (afterBlockId) {
      const lesson = generated.find((candidate) => candidate.blocks?.some((existing) => existing.id === afterBlockId));
      if (!lesson) throw new CourseEditConflictError("anchor_removed");
      target = { lessonId: lesson.id, localIndex: (lesson.blocks ?? []).findIndex((existing) => existing.id === afterBlockId) + 1 };
    } else {
      target = resolveInsertTarget(generated);
    }
    return course.lessons.map((lesson) =>
      lesson.id === target.lessonId ? bumpLesson({ ...lesson, blocks: spliceBlock(lesson.blocks ?? [], block, target.localIndex) }) : lesson,
    );
  });
}

export async function removeBlock(courseId: string, blockId: string, ownerId?: string | null): Promise<Course | undefined> {
  return mutateBlocks(courseId, ownerId, (lesson) => {
    if (!lesson.blocks) return null;
    const blocks = lesson.blocks.filter((block) => block.id !== blockId);
    if (blocks.length === lesson.blocks.length) return null;
    return { ...lesson, blocks };
  });
}

export async function moveBlock(courseId: string, blockId: string, toIndex: number, ownerId?: string | null): Promise<Course | undefined> {
  return mutateBlocks(courseId, ownerId, (lesson) => {
    if (!lesson.blocks) return null;
    const from = lesson.blocks.findIndex((block) => block.id === blockId);
    if (from === -1) return null;
    const blocks = [...lesson.blocks];
    const [moved] = blocks.splice(from, 1);
    const dest = Math.max(0, Math.min(blocks.length, toIndex));
    blocks.splice(dest, 0, moved);
    return { ...lesson, blocks };
  });
}

export async function archiveCourse(id: string, ownerId?: string | null): Promise<Course | undefined> {
  return setCourseArchived(id, ownerId, new Date());
}

export async function unarchiveCourse(id: string, ownerId?: string | null): Promise<Course | undefined> {
  return setCourseArchived(id, ownerId, null);
}

/** Only the course row changes: rewriting the whole aggregate would put an
 * old snapshot of its lessons over a lesson generated meanwhile. */
async function setCourseArchived(id: string, ownerId: string | null | undefined, archivedAt: Date | null): Promise<Course | undefined> {
  const resolvedOwnerId = await requireOwnerId(ownerId, "save course");
  const rows = await getDb()
    .update(coursesTable)
    .set({ archivedAt, version: sql`${coursesTable.version} + 1`, updatedAt: new Date() })
    .where(and(eq(coursesTable.id, id), eq(coursesTable.ownerId, resolvedOwnerId)))
    .returning({ id: coursesTable.id });
  if (!rows[0]) return undefined;
  return getCourseFromDb(id, resolvedOwnerId);
}

/** Edit some lessons of a course from its current state: the course row is
 * locked (lesson publication takes the same lock first), the lessons are read
 * inside the transaction, and only the lessons `edit` replaced are written
 * (their blocks), so a lesson generated meanwhile is never overwritten.
 * `edit` returns the new lesson list (unchanged lessons as the same objects),
 * or null for no change. */
async function editCourseLessons(
  courseId: string,
  ownerId: string | null | undefined,
  edit: (course: Course) => Lesson[] | null,
): Promise<Course | undefined> {
  const resolvedOwnerId = await requireOwnerId(ownerId, "save course");
  return getDb().transaction(async (tx) => {
    const [row] = await tx
      .select()
      .from(coursesTable)
      .where(and(eq(coursesTable.id, courseId), eq(coursesTable.ownerId, resolvedOwnerId)))
      .for("update");
    if (!row) return undefined;
    const lessonRows = await tx.select().from(lessonsTable).where(eq(lessonsTable.courseId, courseId));
    const course = rowToCourse(row, lessonRows);
    const lessons = edit(course);
    if (!lessons) return undefined;
    const original = new Set(course.lessons);
    const statusOf = new Map(course.lessons.map((lesson) => [lesson.id, lesson.status]));
    for (const lesson of lessons) {
      if (original.has(lesson)) continue;
      // A lesson still being written gets its blocks replaced when it is
      // published: an edit now would be silently lost.
      if (statusOf.get(lesson.id) !== "generated") throw new CourseEditConflictError("lesson_generating");
      await tx
        .update(lessonsTable)
        .set({ blocks: lesson.blocks ?? null, version: lesson.version ?? 1, updatedAt: new Date(lesson.updatedAt) })
        .where(and(eq(lessonsTable.id, lesson.id), eq(lessonsTable.courseId, courseId)));
    }
    const saved = bumpCourse({ ...course, lessons });
    await tx
      .update(coursesTable)
      .set({ version: saved.version ?? 1, updatedAt: new Date(saved.updatedAt) })
      .where(eq(coursesTable.id, courseId));
    return saved;
  });
}

/** Lock a course row before changing its lessons or jobs. Deletion,
 * publication and folder reconciliation lock the course first and then reach
 * its children (deletion by cascade), so every transaction that changes two
 * of them starts here and none can wait on a child the other holds. False
 * when the course is gone (or not the owner's). */
export async function lockCourse(
  db: DbOrTx,
  courseId: string,
  ownerId: string | null,
  mode: "key share" | "update" = "key share",
): Promise<boolean> {
  const rows = await db
    .select({ id: coursesTable.id })
    .from(coursesTable)
    .where(ownerId ? and(eq(coursesTable.id, courseId), eq(coursesTable.ownerId, ownerId)) : eq(coursesTable.id, courseId))
    .for(mode);
  return rows.length > 0;
}

/** The lesson a quiz submission settles against, locked for the rest of the
 * transaction; null when the lesson is gone. Taken after lockCourse (course
 * before lesson, as publication and folder reconciliation take them), it
 * serializes submissions to one lesson, so each sees the attempts the one
 * before it committed when deciding completion. */
export async function lockLessonForQuiz(
  db: DbOrTx,
  input: { courseId: string; lessonId: string; ownerId: string },
): Promise<{ blocks: CourseBlock[]; status: LessonStatus; progress: LessonProgress; role: LessonRole } | null> {
  const [row] = await db
    .select({ blocks: lessonsTable.blocks, status: lessonsTable.status, progress: lessonsTable.progress, role: lessonsTable.role })
    .from(lessonsTable)
    .where(and(eq(lessonsTable.id, input.lessonId), eq(lessonsTable.courseId, input.courseId), eq(lessonsTable.ownerId, input.ownerId)))
    .for("no key update");
  if (!row) return null;
  return {
    blocks: (row.blocks as CourseBlock[] | null) ?? [],
    status: row.status as LessonStatus,
    progress: row.progress as LessonProgress,
    role: row.role as LessonRole,
  };
}

/** A lesson's status in this transaction; null when the lesson is gone. */
export async function readLessonStatus(
  db: DbOrTx,
  input: { courseId: string; lessonId: string; ownerId: string },
): Promise<LessonStatus | null> {
  const [row] = await db
    .select({ status: lessonsTable.status })
    .from(lessonsTable)
    .where(and(eq(lessonsTable.id, input.lessonId), eq(lessonsTable.courseId, input.courseId), eq(lessonsTable.ownerId, input.ownerId)));
  return (row?.status as LessonStatus | undefined) ?? null;
}

export async function deleteCourse(id: string, ownerId?: string | null): Promise<boolean> {
  const resolvedOwnerId = await resolveOwnerId(ownerId);
  if (!resolvedOwnerId) return false;
  const rows = await getDb()
    .delete(coursesTable)
    .where(and(eq(coursesTable.id, id), eq(coursesTable.ownerId, resolvedOwnerId)))
    .returning({ id: coursesTable.id });
  return rows.length > 0;
}

/** Apply a transform to the lesson owning a block; returns the saved course or undefined if no lesson matched. */
async function mutateBlocks(
  courseId: string,
  ownerId: string | null | undefined,
  transform: (lesson: Lesson) => Lesson | null,
): Promise<Course | undefined> {
  return editCourseLessons(courseId, ownerId, (course) => {
    let changed = false;
    const lessons = course.lessons.map((lesson) => {
      const next = transform(lesson);
      if (!next) return lesson;
      changed = true;
      return bumpLesson(next);
    });
    return changed ? lessons : null;
  });
}

function sortLessons(lessons: Lesson[]): Lesson[] {
  return [...lessons].sort((a, b) => a.sortKey - b.sortKey);
}

function spliceBlock(blocks: CourseBlock[], block: CourseBlock, localIndex: number): CourseBlock[] {
  const next = [...blocks];
  const idx = localIndex < 0 || localIndex > next.length ? next.length : localIndex;
  next.splice(idx, 0, block);
  return next;
}

// `sortedLessons` must already be filtered to materialized lessons (blocks set).
function resolveInsertTarget(sortedLessons: Lesson[], atIndex?: number): { lessonId: string; localIndex: number } {
  const last = sortedLessons[sortedLessons.length - 1];
  const len = (lesson: Lesson) => lesson.blocks?.length ?? 0;
  if (atIndex === undefined || atIndex < 0) {
    return { lessonId: last.id, localIndex: len(last) };
  }
  let remaining = atIndex;
  for (const lesson of sortedLessons) {
    if (remaining <= len(lesson)) {
      return { lessonId: lesson.id, localIndex: remaining };
    }
    remaining -= len(lesson);
  }
  return { lessonId: last.id, localIndex: len(last) };
}

function bumpLesson(lesson: Lesson): Lesson {
  return { ...lesson, version: (lesson.version ?? 1) + 1, updatedAt: Date.now() };
}

function bumpCourse(course: Course): Course {
  return { ...course, version: (course.version ?? 1) + 1, updatedAt: Date.now() };
}

async function resolveOwnerId(ownerId?: string | null) {
  if (ownerId) return ownerId;
  if (!hasDatabaseUrl()) return null;
  const user = await getCurrentUser();
  return user?.id ?? null;
}

async function requireOwnerId(ownerId: string | null | undefined, action: string) {
  if (!hasDatabaseUrl()) throw new Error("DATABASE_URL is not configured. Primoria persistence requires Postgres.");
  const resolvedOwnerId = await resolveOwnerId(ownerId);
  if (!resolvedOwnerId) throw new Error(`You must sign in to ${action}.`);
  return resolvedOwnerId;
}

/** Insert a single planned (unmaterialized) lesson — used by the learning-progress
 * confirm flow to add a remediation lesson without re-saving the whole course. The
 * id is deterministic so a double-accept is a no-op; the existing row is returned. */
/** Where a remediation of `afterLessonId` goes in the course as it is now:
 * halfway between that lesson and the one after it, or after the last lesson
 * when it has no successor (or is gone). The caller holds the course lock
 * (FOR UPDATE), so no other insertion takes the same place meanwhile. When the
 * two keys leave no distinct midpoint, the course's lessons are renumbered
 * 1..n in their current order first. */
export async function remediationSortKey(
  db: DbOrTx,
  input: { courseId: string; ownerId: string; afterLessonId: string | null },
): Promise<number> {
  const ordered = await db
    .select({ id: lessonsTable.id, sortKey: lessonsTable.sortKey })
    .from(lessonsTable)
    .where(and(eq(lessonsTable.courseId, input.courseId), eq(lessonsTable.ownerId, input.ownerId)))
    .orderBy(asc(lessonsTable.sortKey), asc(lessonsTable.id));
  const index = input.afterLessonId ? ordered.findIndex((lesson) => lesson.id === input.afterLessonId) : -1;
  if (index === -1) return (ordered.at(-1)?.sortKey ?? 0) + 1;
  const current = ordered[index].sortKey;
  const next = ordered[index + 1]?.sortKey;
  if (next === undefined) return current + 1;
  const midpoint = (current + next) / 2;
  if (midpoint > current && midpoint < next) return midpoint;
  for (const [position, lesson] of ordered.entries()) {
    if (lesson.sortKey === position + 1) continue;
    await db
      .update(lessonsTable)
      .set({ sortKey: position + 1 })
      .where(and(eq(lessonsTable.ownerId, input.ownerId), eq(lessonsTable.id, lesson.id)));
  }
  return index + 1.5;
}

export async function insertPlannedLesson(input: {
  id: string;
  courseId: string;
  ownerId: string;
  topicId: string | null;
  title: string;
  description?: string | null;
  role: LessonRole;
  sortKey: number;
  triggeredFrom?: string | null;
  conceptIds?: string[];
}, db: DbOrTx = getDb()): Promise<Lesson> {
  const now = new Date();
  const rows = await db
    .insert(lessonsTable)
    .values({
      id: input.id,
      courseId: input.courseId,
      ownerId: input.ownerId,
      topicId: input.topicId ?? null,
      title: input.title,
      description: input.description ?? "",
      role: input.role,
      progress: "not_started",
      status: "planned",
      sortKey: input.sortKey,
      triggeredFrom: input.triggeredFrom ?? null,
      conceptIds: input.conceptIds ?? [],
      blocks: null,
      estimatedMinutes: null,
      version: 1,
      createdAt: now,
      updatedAt: now,
    })
    .onConflictDoNothing({ target: lessonsTable.id })
    .returning();
  if (rows[0]) await raiseCourseVersion(db, input.courseId);
  const row = rows[0] ?? (await db.select().from(lessonsTable).where(eq(lessonsTable.id, input.id)).limit(1))[0];
  return rowToLesson(row);
}

/** A course's lessons were added or removed: its version is raised in the
 * same transaction (the caller holds the course lock), so of two snapshots of
 * a course the one with the higher version has the newer lesson list. */
export async function raiseCourseVersion(db: DbOrTx, courseId: string): Promise<void> {
  await db.update(coursesTable).set({ version: sql`${coursesTable.version} + 1` }).where(eq(coursesTable.id, courseId));
}

/** Owner-scoped lesson progress transition. Used when a lesson is implicitly
 * completed (all its end-of-lesson quizzes attempted) so the course's resume
 * pointer (first non-completed lesson by sortKey) advances to the next lesson. */
export async function markLessonProgress(
  courseId: string,
  lessonId: string,
  ownerId: string,
  progress: LessonProgress,
  db: DbOrTx = getDb(),
): Promise<void> {
  await db
    .update(lessonsTable)
    .set({ progress, updatedAt: new Date() })
    .where(and(eq(lessonsTable.id, lessonId), eq(lessonsTable.courseId, courseId), eq(lessonsTable.ownerId, ownerId)));
}

/** Outline-enrichment write fence: replace a lesson description only if it
 * still matches the value the enrichment run read, so learner or concurrent
 * edits are never clobbered. Returns true when the row was updated. */
export async function updateLessonDescriptionIfUnchanged(input: {
  lessonId: string;
  courseId: string;
  ownerId: string;
  expectedDescription: string;
  description: string;
}): Promise<boolean> {
  const rows = await getDb()
    .update(lessonsTable)
    .set({ description: input.description, updatedAt: new Date() })
    .where(
      and(
        eq(lessonsTable.id, input.lessonId),
        eq(lessonsTable.courseId, input.courseId),
        eq(lessonsTable.ownerId, input.ownerId),
        eq(lessonsTable.description, input.expectedDescription),
      ),
    )
    .returning({ id: lessonsTable.id });
  return rows.length > 0;
}

/** Outline-enrichment write fence for concept-frontier bundle naming: replace
 * BOTH title and description only if each still matches the value the enrichment
 * run read. If either changed (learner edit, concurrent write), nothing is
 * overwritten. Returns true when the row was updated. */
export async function updateLessonTitleAndDescriptionIfUnchanged(input: {
  lessonId: string;
  courseId: string;
  ownerId: string;
  expectedTitle: string;
  title: string;
  expectedDescription: string;
  description: string;
}): Promise<boolean> {
  const rows = await getDb()
    .update(lessonsTable)
    .set({ title: input.title, description: input.description, updatedAt: new Date() })
    .where(
      and(
        eq(lessonsTable.id, input.lessonId),
        eq(lessonsTable.courseId, input.courseId),
        eq(lessonsTable.ownerId, input.ownerId),
        eq(lessonsTable.title, input.expectedTitle),
        eq(lessonsTable.description, input.expectedDescription),
      ),
    )
    .returning({ id: lessonsTable.id });
  return rows.length > 0;
}

async function saveCourseToDb(course: Course, ownerId: string, db?: DbOrTx) {
  const courseRow = courseToRow(course, ownerId);
  const lessonRows = course.lessons.map((lesson) => lessonToRow(lesson, course.id, ownerId));
  const write = async (tx: DbOrTx) => {
    await tx
      .insert(coursesTable)
      .values(courseRow)
      .onConflictDoUpdate({
        target: coursesTable.id,
        set: {
          ownerId: courseRow.ownerId,
          title: courseRow.title,
          topic: courseRow.topic,
          summary: courseRow.summary,
          estimatedMinutes: courseRow.estimatedMinutes,
          anchorConceptId: courseRow.anchorConceptId,
          graphId: courseRow.graphId,
          scopeKey: courseRow.scopeKey,
          language: courseRow.language,
          archivedAt: courseRow.archivedAt,
          version: courseRow.version,
          updatedAt: courseRow.updatedAt,
        },
      });
    // Lessons are owned by the course, but a lesson row has FK children (lesson
    // generation jobs/checkpoints, ON DELETE CASCADE). Upsert surviving lessons
    // instead of delete-all+insert so those children are not cascade-deleted; then
    // remove only lessons no longer in the set.
    const keepIds = lessonRows.map((row) => row.id);
    for (const row of lessonRows) {
      await tx
        .insert(lessonsTable)
        .values(row)
        .onConflictDoUpdate({
          target: lessonsTable.id,
          set: {
            courseId: row.courseId,
            ownerId: row.ownerId,
            topicId: row.topicId,
            conceptIds: row.conceptIds,
            title: row.title,
            // Description has dedicated create/insert and fenced enrichment
            // writes. Aggregate saves must not restore a stale snapshot.
            role: row.role,
            progress: row.progress,
            status: row.status,
            sortKey: row.sortKey,
            triggeredFrom: row.triggeredFrom,
            blocks: row.blocks,
            estimatedMinutes: row.estimatedMinutes,
            version: row.version,
            updatedAt: row.updatedAt,
          },
        });
    }
    await tx
      .delete(lessonsTable)
      .where(
        keepIds.length > 0
          ? and(eq(lessonsTable.courseId, course.id), notInArray(lessonsTable.id, keepIds))
          : eq(lessonsTable.courseId, course.id),
      );
  };
  await (db ? write(db) : getDb().transaction(write));
}

/** The course and its lessons in one statement, so they are read at one
 * moment: its version then matches its lesson list (see raiseCourseVersion). */
async function getCourseFromDb(id: string, ownerId: string, db: DbOrTx = getDb()): Promise<Course | undefined> {
  const rows = await db
    .select({ course: coursesTable, lesson: lessonsTable })
    .from(coursesTable)
    .leftJoin(lessonsTable, eq(lessonsTable.courseId, coursesTable.id))
    .where(and(eq(coursesTable.id, id), eq(coursesTable.ownerId, ownerId)));
  if (!rows[0]) return undefined;
  return rowToCourse(rows[0].course, rows.flatMap((row) => (row.lesson ? [row.lesson] : [])));
}

async function listCourseSummariesFromDb(ownerId: string, options: { includeArchived?: boolean } = {}): Promise<CourseSummary[]> {
  const whereClause = options.includeArchived
    ? eq(coursesTable.ownerId, ownerId)
    : and(eq(coursesTable.ownerId, ownerId), isNull(coursesTable.archivedAt));
  const rows = await getDb().select().from(coursesTable).where(whereClause).orderBy(desc(coursesTable.updatedAt));
  if (rows.length === 0) return [];
  const lessonRows = await getDb()
    .select()
    .from(lessonsTable)
    .where(inArray(lessonsTable.courseId, rows.map((row) => row.id)));
  const lessonsByCourse = new Map<string, (typeof lessonsTable.$inferSelect)[]>();
  for (const lesson of lessonRows) {
    const list = lessonsByCourse.get(lesson.courseId) ?? [];
    list.push(lesson);
    lessonsByCourse.set(lesson.courseId, list);
  }
  const courses = rows.map((row) => rowToCourse(row, lessonsByCourse.get(row.id) ?? []));
  const coverUrls = await findCourseCoverUrls(courses);
  return courses.map((course) => {
    const summary = summarizeCourse(course);
    const coverUrl = coverUrls.get(course.id);
    return coverUrl ? { ...summary, coverUrl } : summary;
  });
}

export function courseToRow(course: Course, ownerId: string) {
  return {
    id: course.id,
    ownerId,
    title: course.title,
    topic: course.topic,
    summary: course.summary,
    estimatedMinutes: course.estimatedMinutes,
    anchorConceptId: course.anchorConceptId ?? null,
    graphId: course.graphId ?? null,
    scopeKey: course.scopeKey ?? null,
    language: course.language ?? null,
    archivedAt: course.archivedAt ? new Date(course.archivedAt) : null,
    version: course.version ?? 1,
    createdAt: new Date(course.createdAt),
    updatedAt: new Date(course.updatedAt),
  };
}

export function lessonToRow(lesson: Lesson, courseId: string, ownerId: string) {
  return {
    id: lesson.id,
    courseId,
    ownerId,
    topicId: lesson.topicId ?? null,
    conceptIds: lesson.conceptIds ?? [],
    title: lesson.title,
    description: lesson.description ?? "",
    role: lesson.role,
    progress: lesson.progress,
    status: lesson.status,
    sortKey: lesson.sortKey,
    triggeredFrom: lesson.triggeredFrom ?? null,
    blocks: lesson.blocks ?? null,
    estimatedMinutes: lesson.estimatedMinutes ?? null,
    version: lesson.version ?? 1,
    createdAt: new Date(lesson.createdAt),
    updatedAt: new Date(lesson.updatedAt),
  };
}

function rowToCourse(row: typeof coursesTable.$inferSelect, lessonRows: (typeof lessonsTable.$inferSelect)[]): Course {
  return {
    id: row.id,
    title: row.title,
    topic: row.topic,
    summary: row.summary,
    estimatedMinutes: Number(row.estimatedMinutes),
    anchorConceptId: row.anchorConceptId ?? null,
    graphId: row.graphId ?? null,
    scopeKey: row.scopeKey ?? null,
    language: row.language ?? null,
    lessons: sortLessons(lessonRows.map(rowToLesson)),
    archivedAt: row.archivedAt?.getTime() ?? null,
    version: row.version ?? 1,
    createdAt: row.createdAt.getTime(),
    updatedAt: row.updatedAt.getTime(),
  };
}

function rowToLesson(row: typeof lessonsTable.$inferSelect): Lesson {
  return {
    id: row.id,
    title: row.title,
    description: row.description ?? "",
    role: row.role as LessonRole,
    progress: row.progress as LessonProgress,
    status: row.status as LessonStatus,
    sortKey: Number(row.sortKey),
    topicId: row.topicId ?? null,
    conceptIds: (row.conceptIds as string[] | null) ?? [],
    triggeredFrom: row.triggeredFrom ?? null,
    blocks: (row.blocks as CourseBlock[] | null)?.map(upgradeInteractiveBlock) ?? null,
    estimatedMinutes: row.estimatedMinutes === null ? null : Number(row.estimatedMinutes),
    version: row.version ?? 1,
    createdAt: row.createdAt.getTime(),
    updatedAt: row.updatedAt.getTime(),
  };
}
