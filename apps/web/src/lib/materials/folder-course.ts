import {
  buildCourseScopeKey,
  initializeCourseOutline,
  isOwnerScopeUniqueViolation,
  scheduleNewCourseFollowUps,
} from "../ai/deepagent/course-generator";
import { enqueueLessonGenerationJob } from "../courses/lesson-generation-jobs";
import { getCourseByScopeKey, insertPlannedLesson } from "../courses/store";
import type { Course } from "../courses/types";
import { and, asc, eq, isNull, ne } from "drizzle-orm";
import { getDb, type DbOrTx, type DbTransaction } from "../db/client";
import { courses, lessonGenerationJobs, lessons } from "../db/schema";
import { listConceptMasteryByOwner } from "../mastery/owner-store";
import { getUserPreferences, type UserPreferences } from "../settings/user-settings";
import { folderGraphId } from "./folder-graph";
import { folderGraphTeachable } from "./folder-graph-teachable";
import { getFolder } from "./folders";
import { planFolderCourseAdditions, reconcileFolderCourses } from "./folder-course-reconcile";
import { lockFolderGraphs } from "./lecture-kg-jobs";
import { getMaterialGraph } from "./material-graph-store";
import { scheduleMaterialIndexing } from "./semantic-index";

export { planFolderCourseAdditions };

// Course from a subject folder's KG (docs/product/subject-folders.md §4.4):
// the normal concept-frontier outline (2–3 unmastered concepts per lesson, in
// graph order) under scope `graph:<folder graph>:full`, so one folder has one
// course. The outline is a snapshot; "sync" inserts lessons for concepts that
// later lectures added, each placed before the first lesson that teaches a
// later concept.

export type FolderCourseErrorCode = "folder_not_found" | "no_graph" | "no_course";

export class FolderCourseError extends Error {
  constructor(readonly code: FolderCourseErrorCode, message: string) {
    super(message);
    this.name = "FolderCourseError";
  }
}

export type FolderCourseState = { courseId: string; title: string; lessonCount: number; newConceptCount: number };

export function folderCourseScopeKey(folderId: string): string {
  return buildCourseScopeKey({ graphId: folderGraphId(folderId) })!;
}

async function folderGraph(ownerId: string, folderId: string) {
  const folder = await getFolder(ownerId, folderId);
  if (!folder || folder.kind !== "subject") throw new FolderCourseError("folder_not_found", "Folder not found.");
  const record = await getMaterialGraph(folderGraphId(folderId), ownerId);
  return { folder, record };
}

async function masteredConcepts(ownerId: string, graphId: string): Promise<Set<string>> {
  const rows = await listConceptMasteryByOwner(ownerId, graphId).catch(() => []);
  return new Set(rows.filter((row) => row.status === "mastered").map((row) => row.conceptId));
}

export async function loadFolderCourseState(ownerId: string, folderId: string): Promise<FolderCourseState | null> {
  const course = await getCourseByScopeKey(ownerId, folderCourseScopeKey(folderId));
  if (!course) return null;
  const record = await getMaterialGraph(folderGraphId(folderId), ownerId);
  const additions = record && await folderGraphTeachable(getDb(), record)
    ? planFolderCourseAdditions({
        courseId: course.id,
        lessons: course.lessons,
        graph: record.graph,
        mastered: await masteredConcepts(ownerId, record.graphId),
        language: course.language ?? null,
        now: Date.now(),
      })
    : [];
  return {
    courseId: course.id,
    title: course.title,
    lessonCount: course.lessons.length,
    newConceptCount: additions.reduce((total, lesson) => total + (lesson.conceptIds?.length ?? 0), 0),
  };
}

/** Create (or reuse) the folder's course; the first lesson generates in a worker. */
export async function createFolderCourse(ownerId: string, folderId: string): Promise<{ courseId: string; created: boolean }> {
  const folder = await getFolder(ownerId, folderId);
  if (!folder || folder.kind !== "subject") throw new FolderCourseError("folder_not_found", "Folder not found.");
  // Read before the transaction (a pool may have a single connection).
  const preferences = await getUserPreferences(ownerId);
  const mastered = await masteredConcepts(ownerId, folderGraphId(folderId));
  for (let attempt = 0; ; attempt += 1) {
    try {
      const result = await getDb().transaction((tx) => settleFolderCourse(tx, { ownerId, folderId, folderName: folder.name, preferences, mastered }));
      // Thrown once the transaction has committed (an orphan it removed stays removed).
      if (!result) throw new FolderCourseError("no_graph", "This folder has no analyzed lectures yet.");
      if (result.newCourse) {
        scheduleNewCourseFollowUps(result.newCourse, ownerId);
        scheduleMaterialIndexing(ownerId, result.materialIds);
      }
      return { courseId: result.courseId, created: Boolean(result.newCourse) };
    } catch (error) {
      // A course for this scope committed outside the folder lock: look again.
      if (attempt === 0 && isOwnerScopeUniqueViolation(error)) continue;
      throw error;
    }
  }
}

/** The whole decision under the folder's graph lock, in one transaction: the
 * graph and the folder's course are read as they are now, and a course is
 * created or reused with its first lesson queued, or removed, before any
 * rebuild or other creator can act. An existing course is locked before its
 * lessons (the course → job → lesson order of publication and deletion). A
 * course nothing has started (no lesson job, every lesson planned: a creation
 * that failed midway) is reconciled to the graph and started; one with
 * nothing left to teach, or on a graph that is gone, is removed. Null: the
 * folder has no graph (nothing to create). */
async function settleFolderCourse(
  tx: DbTransaction,
  input: { ownerId: string; folderId: string; folderName: string; preferences: UserPreferences; mastered: Set<string> },
): Promise<{ courseId: string; newCourse: Course | null; materialIds: string[] } | null> {
  const { ownerId, folderId } = input;
  await lockFolderGraphs(tx, [folderId]);
  const record = await lockedFolderGraph(tx, ownerId, folderId);
  const graph = record && await folderGraphTeachable(tx, record) ? record : null;
  const [existing] = await tx
    .select({ id: courses.id })
    .from(courses)
    .where(and(eq(courses.ownerId, ownerId), eq(courses.scopeKey, folderCourseScopeKey(folderId)), isNull(courses.archivedAt)))
    .limit(1)
    .for("update");
  if (existing) {
    if (await courseStarted(tx, ownerId, existing.id)) return { courseId: existing.id, newCourse: null, materialIds: [] };
    if (graph) {
      await reconcileFolderCourses(tx, ownerId, graph.graph);
      const first = await firstLesson(tx, ownerId, existing.id);
      if (first) {
        await enqueueLessonGenerationJob({ ownerId, courseId: existing.id, lessonId: first }, tx);
        return { courseId: existing.id, newCourse: null, materialIds: [] };
      }
    }
    await tx.delete(courses).where(and(eq(courses.id, existing.id), eq(courses.ownerId, ownerId)));
  }
  if (!graph) return null;

  const preferred = input.preferences.contentLanguage;
  const language = preferred === "zh" || preferred === "en" ? preferred : graph.language === "en" ? "en" : "zh";
  const { course, firstLesson: first } = await initializeCourseOutline({
    ownerId,
    topic: graph.title,
    source: "cold_start",
    language,
    generatedGraph: graph.graph,
    summary: language === "zh"
      ? `按文件夹「${input.folderName}」里的讲义与知识图谱生成的课程`
      : `A course built from the lectures and knowledge graph in your "${input.folderName}" folder`,
    db: tx,
    masteredConceptIds: input.mastered,
  });
  await enqueueLessonGenerationJob({ ownerId, courseId: course.id, lessonId: first.id }, tx);
  return { courseId: course.id, newCourse: course, materialIds: graph.materialIds };
}

/** The folder's graph, read under the folder's graph lock (taken by the
 * caller) after checking the folder is still there: a deletion that won the
 * lock has detached the graph (kept for the courses on it), and a detached
 * snapshot must not start or extend a course in the folder's name. */
async function lockedFolderGraph(tx: DbTransaction, ownerId: string, folderId: string) {
  const folder = await getFolder(ownerId, folderId, tx);
  if (!folder || folder.kind !== "subject") throw new FolderCourseError("folder_not_found", "Folder not found.");
  const record = await getMaterialGraph(folderGraphId(folderId), ownerId, tx);
  return record && record.folderId === folderId ? record : null;
}

/** A course has started once any of its lessons has a job or left "planned". */
async function courseStarted(tx: DbOrTx, ownerId: string, courseId: string): Promise<boolean> {
  const [job] = await tx
    .select({ id: lessonGenerationJobs.id })
    .from(lessonGenerationJobs)
    .where(and(eq(lessonGenerationJobs.courseId, courseId), eq(lessonGenerationJobs.ownerId, ownerId)))
    .limit(1);
  if (job) return true;
  const [lesson] = await tx
    .select({ id: lessons.id })
    .from(lessons)
    .where(and(eq(lessons.courseId, courseId), eq(lessons.ownerId, ownerId), ne(lessons.status, "planned")))
    .limit(1);
  return Boolean(lesson);
}

async function firstLesson(tx: DbOrTx, ownerId: string, courseId: string): Promise<string | null> {
  const [first] = await tx
    .select({ id: lessons.id })
    .from(lessons)
    .where(and(eq(lessons.courseId, courseId), eq(lessons.ownerId, ownerId)))
    .orderBy(asc(lessons.sortKey))
    .limit(1);
  return first?.id ?? null;
}

/** Insert planned lessons for concepts later lectures added. */
export async function syncFolderCourse(ownerId: string, folderId: string): Promise<{ courseId: string; added: number }> {
  const { record: initial } = await folderGraph(ownerId, folderId);
  const mastered = initial ? await masteredConcepts(ownerId, initial.graphId) : new Set<string>();
  // Planned and inserted under the folder's graph lock, from the graph and
  // lessons as they are then: a rebuild cannot remove concepts in between.
  const result = await getDb().transaction(async (tx) => {
    await lockFolderGraphs(tx, [folderId]);
    const record = await lockedFolderGraph(tx, ownerId, folderId);
    // The course is locked before its lessons are read and added (a deletion
    // locks the course first too).
    const [locked] = await tx
      .select({ id: courses.id })
      .from(courses)
      .where(and(eq(courses.ownerId, ownerId), eq(courses.scopeKey, folderCourseScopeKey(folderId)), isNull(courses.archivedAt)))
      .limit(1)
      .for("update");
    const course = locked ? await getCourseByScopeKey(ownerId, folderCourseScopeKey(folderId), tx) : undefined;
    if (!course) throw new FolderCourseError("no_course", "This folder has no course yet.");
    if (!record || !(await folderGraphTeachable(tx, record))) return { courseId: course.id, added: 0, materialIds: [] as string[] };
    const additions = planFolderCourseAdditions({
      courseId: course.id,
      lessons: course.lessons,
      graph: record.graph,
      mastered,
      language: course.language ?? null,
      now: Date.now(),
    });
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
        tx,
      );
    }
    return { courseId: course.id, added: additions.length, materialIds: record.materialIds };
  });
  if (result.added > 0) scheduleMaterialIndexing(ownerId, result.materialIds);
  return { courseId: result.courseId, added: result.added };
}
