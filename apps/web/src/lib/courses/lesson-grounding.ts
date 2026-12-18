import { createHash } from "node:crypto";
import { and, eq } from "drizzle-orm";

import type { DbOrTx } from "../db/client";
import { courses, lessons } from "../db/schema";
import type { TopicConcept, TopicGraph } from "../knowledge-graph/topic-graph";
import { getMaterialGraph, type MaterialGraphRecord } from "../materials/material-graph-store";
import { isMaterialGraphId } from "../materials/types";

/** The grounding of a lesson on a graph nothing rebuilds (library, generated,
 * freeform): it cannot change under a job. */
export const STATIC_GROUNDING = "static";

/** The concepts a lesson teaches in `graph`: its own concepts the graph still
 * has, or (a lesson anchored by its topic alone, or whose concepts all left)
 * the concepts of its topic. */
export function lessonConceptsIn(
  graph: TopicGraph,
  conceptIds: string[] | null | undefined,
  topicId: string | null | undefined,
): TopicConcept[] {
  const conceptById = new Map<string, TopicConcept>();
  for (const topic of graph.topics) for (const concept of topic.conceptIds) conceptById.set(concept.conceptId, concept);
  const resolved = (conceptIds ?? []).map((id) => conceptById.get(id)).filter((concept): concept is TopicConcept => Boolean(concept));
  if (resolved.length > 0) return resolved;
  return graph.topics.find((topic) => topic.topicId === topicId)?.conceptIds ?? [];
}

/** What a lesson on a material graph is written from, besides the learner:
 * its concepts and the source chunks behind each (a chunk's text never
 * changes under its reference, so the references stand for the excerpts). A
 * folder rebuild that moves the lesson's concepts or their sources changes
 * it: checkpoints written under another key are not reused, and the final
 * publication is refused (see publishLessonAndCompleteJob). */
export function materialGroundingKey(
  record: Pick<MaterialGraphRecord, "graph" | "conceptSources">,
  lesson: { conceptIds?: string[] | null; topicId?: string | null },
): string {
  const concepts = lessonConceptsIn(record.graph, lesson.conceptIds, lesson.topicId);
  const payload = concepts.map((concept) => [
    concept.conceptId,
    concept.name,
    concept.nameZh ?? null,
    record.conceptSources[concept.conceptId] ?? [],
  ]);
  return createHash("sha256").update(JSON.stringify(payload)).digest("hex").slice(0, 32);
}

/** The cache scope of a picture drawn for a block of a material course
 * outside the lesson worker (the course editor), as mediaAssetCacheKey takes
 * it: the containing lesson's grounding key, which is also what the worker
 * scoped the lesson's pictures by, so a concept's picture is reused only while
 * the lesson is written from the same sources. A lesson its graph no longer
 * teaches (kept after its lecture went) gets a scope of its own; a block in
 * no lesson, one of its own. Null for other courses, and for a block not
 * placed yet (its picture has no concepts, and is keyed by its prompt). */
export async function blockImageScope(
  course: { graphId?: string | null; lessons: { id: string; topicId?: string | null; conceptIds?: string[] | null; blocks?: { id: string }[] | null }[] },
  ownerId: string,
  blockId: string | undefined,
  db?: DbOrTx,
): Promise<string | null> {
  if (!isMaterialGraphId(course.graphId) || !blockId) return null;
  const lesson = course.lessons.find((entry) => entry.blocks?.some((block) => block.id === blockId));
  if (!lesson) return `block:${blockId}`;
  const record = await getMaterialGraph(course.graphId!, ownerId, db);
  const conceptIds = lesson.conceptIds ?? [];
  const present = new Set(record?.graph.topics.flatMap((topic) => topic.conceptIds.map((concept) => concept.conceptId)) ?? []);
  const taught = record && (conceptIds.length > 0
    ? conceptIds.some((id) => present.has(id))
    : record.graph.topics.some((topic) => topic.topicId === lesson.topicId));
  return taught ? materialGroundingKey(record, lesson) : `lesson:${lesson.id}`;
}

/** The lesson's grounding key as stored now, read through `db` (the
 * publication's transaction, under the course lock that folder rebuilds also
 * take). Null when the course, the lesson or its material graph is gone. */
export async function currentGroundingKey(
  db: DbOrTx,
  input: { ownerId: string; courseId: string; lessonId: string },
): Promise<string | null> {
  const [course] = await db
    .select({ graphId: courses.graphId })
    .from(courses)
    .where(and(eq(courses.id, input.courseId), eq(courses.ownerId, input.ownerId)));
  if (!course) return null;
  const [lesson] = await db
    .select({ topicId: lessons.topicId, conceptIds: lessons.conceptIds })
    .from(lessons)
    .where(and(eq(lessons.id, input.lessonId), eq(lessons.courseId, input.courseId)));
  if (!lesson) return null;
  if (!isMaterialGraphId(course.graphId)) return STATIC_GROUNDING;
  const record = await getMaterialGraph(course.graphId!, input.ownerId, db);
  if (!record) return null;
  return materialGroundingKey(record, { topicId: lesson.topicId, conceptIds: (lesson.conceptIds as string[] | null) ?? [] });
}
