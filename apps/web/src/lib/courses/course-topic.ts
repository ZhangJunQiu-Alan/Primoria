import { and, eq } from "drizzle-orm";

import type { DbOrTx } from "../db/client";
import { courses } from "../db/schema";
import type { TopicGraph } from "../knowledge-graph/topic-graph";
import { folderGraphTeachable } from "../materials/folder-graph-teachable";
import { getMaterialGraph } from "../materials/material-graph-store";
import { isMaterialGraphId } from "../materials/types";
import { resolveCourseTopicGraph } from "./course-graph";

export type RemediationTarget = { topicId: string | null; conceptIds: string[] };

/** Where a remediation lesson belongs in the course's graph as it is now, or
 * null when the graph no longer teaches its target. A decision names the weak
 * concept: the lesson goes to the topic that teaches that concept today (a
 * reordered folder moves a shared concept to its earliest lecture) and is
 * about that concept alone. A decision without one keeps its topic, if the
 * graph still has it. A material or folder graph loses the topics of a
 * deleted lecture, and a folder graph kept only for generated lessons
 * teaches nothing new. */
export async function resolveRemediationTarget(
  db: DbOrTx,
  input: { courseId: string; ownerId: string; topicId: string | null | undefined; conceptId: string | null | undefined },
): Promise<RemediationTarget | null> {
  const [course] = await db
    .select({ graphId: courses.graphId })
    .from(courses)
    .where(and(eq(courses.id, input.courseId), eq(courses.ownerId, input.ownerId)));
  if (!course) return null;
  if (!course.graphId) return input.conceptId ? null : { topicId: input.topicId ?? null, conceptIds: [] };
  let graph: TopicGraph | null;
  if (isMaterialGraphId(course.graphId)) {
    const record = await getMaterialGraph(course.graphId, input.ownerId, db);
    graph = record && (await folderGraphTeachable(db, record)) ? record.graph : null;
  } else {
    graph = await resolveCourseTopicGraph(course.graphId, input.ownerId, db);
  }
  if (!graph) return null;
  if (input.conceptId) {
    const topic = graph.topics.find((entry) => entry.conceptIds.some((concept) => concept.conceptId === input.conceptId));
    return topic ? { topicId: topic.topicId, conceptIds: [input.conceptId] } : null;
  }
  if (!input.topicId) return { topicId: null, conceptIds: [] };
  return graph.topics.some((entry) => entry.topicId === input.topicId) ? { topicId: input.topicId, conceptIds: [] } : null;
}
