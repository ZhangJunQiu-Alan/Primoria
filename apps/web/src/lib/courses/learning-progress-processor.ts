import { and, eq } from "drizzle-orm";
import { getDb } from "../db/client";
import { learningEvents } from "../db/schema";
import { readLessonAnchor } from "./lesson-anchor";
import { lockCourse } from "./store";
import { courseGraphTeachable } from "../materials/folder-graph-teachable";
import { LeaseLostError } from "../ai/course-generation/generation-errors";
import { listConceptMasteryByOwner, lockOwnerMastery, upsertConceptMasteryByOwner } from "../mastery/owner-store";
import { computeMasteryUpdates, type ConceptEvidence } from "../mastery/rules";
import type { MasteryStatus } from "../mastery/store";
import { decideNextStep } from "./learning-progress-decider";
import { applyCourseCompletionProgression, applyMasteryProgression } from "../gamification/store";
import { recordLearningEvent } from "../learning-events/store";
import { getUserPreferences } from "../settings/user-settings";
import {
  completeLearningProgressJobWithDecision,
  lockLearningProgressFence,
  updateLearningProgressStage,
  type LearningProgressClaim,
} from "./learning-progress-jobs";

// One claimed job (docs/product/feature_specification.md §163): ① update concept
// mastery from this lesson's quiz evidence, ② decide the next step and record
// it as a pending recommendation. Both stages commit in one fenced transaction:
// the mastery rule is not idempotent (applying the same evidence twice can
// downgrade twice), so a job is either wholly applied and completed or not at
// all, and a reclaimed job starts from the state its earlier attempt left.

export type LearningProgressOutcome = {
  ownerId: string;
  courseId: string;
  lessonId: string;
  decisionKind: string;
};

/** Read this lesson's per-concept quiz evidence from learning_events. Only
 * concept-tagged questions contribute (conceptId is null until quiz prompts emit
 * tags — in which case the mastery stage has no evidence and we recommend next). */
async function loadQuizEvidence(ownerId: string, lessonId: string): Promise<Map<string, ConceptEvidence>> {
  const rows = await getDb()
    .select()
    .from(learningEvents)
    .where(and(eq(learningEvents.ownerId, ownerId), eq(learningEvents.lessonId, lessonId), eq(learningEvents.type, "quiz.submit")));
  const evidence = new Map<string, ConceptEvidence>();
  for (const row of rows) {
    const conceptId = row.conceptId;
    if (!conceptId) continue;
    const payload = row.payload as { is_correct?: boolean };
    const entry = evidence.get(conceptId) ?? { correct: 0, total: 0 };
    entry.total += 1;
    if (payload?.is_correct) entry.correct += 1;
    evidence.set(conceptId, entry);
  }
  return evidence;
}

export async function processLearningProgressJob(claim: LearningProgressClaim): Promise<LearningProgressOutcome> {
  const { id: jobId, ownerId, courseId, lessonId } = claim.job;
  const fence = { jobId, workerId: claim.workerId, leaseToken: claim.leaseToken };

  if (!(await updateLearningProgressStage(fence, "mastery"))) throw new LeaseLostError("lease lost before mastery update");
  const evidence = await loadQuizEvidence(ownerId, lessonId);
  const preferences = await getUserPreferences(ownerId);

  // The course (before the job, as the recommendation routes take them), this
  // job's lease (row lock) and the learner's mastery lock are held from
  // reading the outline to completing the job: a folder rebuild commits a
  // course's outline and graph only under its course lock, so the next lesson
  // decided on is one the outline still has; an executor whose lease expired
  // writes nothing; two writers of one learner's mastery never compute from
  // the same old snapshot.
  const decision = await getDb().transaction(async (tx) => {
    await lockCourse(tx, courseId, ownerId);
    if (!(await lockLearningProgressFence(fence, tx))) throw new LeaseLostError("lease lost before mastery update");
    await lockOwnerMastery(tx, ownerId);
    const { course, lesson, graphId, graph, topic } = await readLessonAnchor({ ownerId, courseId, lessonId }, tx);
    // A graph nothing can be generated from any more (its last lecture went;
    // a graph the previous runtime kept may still list lessons never
    // written): no remediation, and the next lesson is the next one already
    // written, as accepting any other could only be refused.
    const canGenerateLessons = await courseGraphTeachable(tx, { courseId, ownerId });
    const sorted = [...course.lessons].sort((a, b) => a.sortKey - b.sortKey);
    const currentIndex = sorted.findIndex((entry) => entry.id === lessonId);
    const remaining = currentIndex >= 0 ? sorted.slice(currentIndex + 1) : [];
    const nextLesson = canGenerateLessons
      ? remaining[0] ?? null
      : remaining.find((entry) => entry.status === "generated") ?? null;
    const currentConceptIds = (lesson.conceptIds?.length ?? 0) > 0
      ? lesson.conceptIds!
      : topic.conceptIds.map((concept) => concept.conceptId);

    // ① mastery
    const currentList = await listConceptMasteryByOwner(ownerId, graphId, tx);
    const masteryByConcept = new Map<string, MasteryStatus>(currentList.map((m) => [m.conceptId, m.status]));
    const updates = computeMasteryUpdates(evidence, masteryByConcept);
    for (const update of updates) {
      await upsertConceptMasteryByOwner(ownerId, graphId, update.conceptId, update.status, update.score, tx);
      await applyMasteryProgression(tx, {
        ownerId,
        graphId,
        conceptId: update.conceptId,
        sourceId: jobId,
        previousStatus: masteryByConcept.get(update.conceptId),
        nextStatus: update.status,
        timeZone: preferences.timeZone,
        occurredAt: new Date(claim.job.createdAt),
      });
    }
    for (const update of updates) masteryByConcept.set(update.conceptId, update.status);

    // ② decision
    const next = decideNextStep({
      graphId,
      language: course.language,
      graph,
      canRemediate: canGenerateLessons,
      currentTopicId: topic.topicId,
      currentConceptIds,
      currentLessonSortKey: lesson.sortKey,
      nextLesson: nextLesson
        ? { id: nextLesson.id, title: nextLesson.title, topicId: nextLesson.topicId ?? null, sortKey: nextLesson.sortKey }
        : null,
      masteryByConcept,
    });
    const completed = await completeLearningProgressJobWithDecision(fence, next, tx);
    // Locked above, so the fence still holds; a miss means the job changed
    // under the lock: roll everything back.
    if (!completed.ok) throw new LeaseLostError("lease lost before recording decision");
    if (next.kind === "course_complete") {
      await recordLearningEvent(
        {
          type: "course.completed",
          ownerId,
          id: `course_completed_${courseId}`,
          courseId,
          graphId,
        },
        tx,
      );
      await applyCourseCompletionProgression(tx, { ownerId, courseId });
    }
    return next;
  });

  return { ownerId, courseId, lessonId, decisionKind: decision.kind };
}
