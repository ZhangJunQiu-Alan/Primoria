import {
  initializeCourseOutline,
  isOwnerScopeUniqueViolation,
  scheduleNewCourseFollowUps,
  type InitializeCourseOutlineResult,
} from "../ai/deepagent/course-generator";
import { enqueueLessonGenerationJob } from "../courses/lesson-generation-jobs";
import { getDb } from "../db/client";
import { listConceptMasteryByOwner } from "../mastery/owner-store";
import { retryOnMaterialMoved } from "./lecture-kg-jobs";
import { saveMaterialGraph, type PreparedMaterialGraph } from "./material-graph-store";
import { lockMaterialSet } from "./store";

export type MaterialSetCourse = InitializeCourseOutlineResult & {
  enqueued: Awaited<ReturnType<typeof enqueueLessonGenerationJob>>;
};

/** The course of a hand-picked material set, once its graph is prepared (the
 * model call, outside any transaction): the graph, the course (this set's
 * course is reused) and its first lesson job are saved in one transaction
 * that holds the files (lockMaterialSet), so a file deleted while the graph
 * was designed leaves nothing behind, and a deletion that comes after finds
 * the course and is refused (deleteMaterial). A course of this set restored
 * from the archive meanwhile (which takes no file lock) is found by a second
 * transaction and reused. Null: a file is gone. */
export async function settleMaterialSetCourse(input: {
  ownerId: string;
  materialIds: string[];
  prepared: PreparedMaterialGraph;
  language: "zh" | "en";
  summary: string;
}): Promise<MaterialSetCourse | null> {
  const { ownerId, prepared } = input;
  const mastered = new Set(
    (await listConceptMasteryByOwner(ownerId, prepared.graphId).catch(() => []))
      .filter((row) => row.status === "mastered")
      .map((row) => row.conceptId),
  );
  const settle = () => retryOnMaterialMoved(() => getDb().transaction(async (tx) => {
    if (!(await lockMaterialSet(tx, ownerId, input.materialIds))) return null;
    const saved = await saveMaterialGraph(tx, prepared);
    if (!saved) return null;
    const outline = await initializeCourseOutline({
      ownerId,
      topic: saved.record.title,
      source: "cold_start",
      language: input.language,
      generatedGraph: saved.record.graph,
      summary: input.summary,
      db: tx,
      reuseInTransaction: true,
      masteredConceptIds: mastered,
    });
    const enqueued = await enqueueLessonGenerationJob({ ownerId, courseId: outline.course.id, lessonId: outline.firstLesson.id }, tx);
    return { ...outline, enqueued };
  }));
  let settled: MaterialSetCourse | null;
  try {
    settled = await settle();
  } catch (error) {
    if (!isOwnerScopeUniqueViolation(error)) throw error;
    settled = await settle();
  }
  if (settled?.isNewCourse) scheduleNewCourseFollowUps(settled.course, ownerId);
  return settled;
}
