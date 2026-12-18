import type { TopicGraph, TopicNode } from "../knowledge-graph/topic-graph";
import { ContextError } from "../ai/course-generation/generation-errors";
import { isMaterialGraphId } from "../materials/types";
import { resolveCourseTopicGraph } from "./course-graph";
import { getCourse } from "./store";
import type { Course, Lesson } from "./types";
import type { DbOrTx } from "../db/client";

export type LessonAnchor = {
  course: Course;
  lesson: Lesson;
  graphId: string;
  graph: TopicGraph;
  topic: TopicNode;
  /** The lesson as published, on a topic its graph no longer has (see
   * historicalTopic). */
  historical?: boolean;
};

/** A completed lesson's course, graph and topic, for the jobs that run after
 * it (learning progress, fact extraction). The course and the graph are read
 * separately, and a folder rebuild between the two reads re-anchors the lesson
 * to a topic the course read did not show yet — one that is gone, or one that
 * stayed but no longer holds the lesson's concept (see staleTopicAnchor): such
 * a pair is read once more before it counts (a rebuild commits its graph and
 * its lessons together, so the second read sees both). */
export async function loadLessonAnchor(input: { ownerId: string; courseId: string; lessonId: string }): Promise<LessonAnchor> {
  try {
    const first = await readLessonAnchor(input);
    // A lesson read as kept after its lecture went may only have been read
    // before the rebuild that re-anchored it: read once more before it counts.
    if (!first.historical) return first;
  } catch (error) {
    if (!(error instanceof ContextError)) throw error;
  }
  return readLessonAnchor(input);
}

/** One read of the anchor. With a transaction holding the course (lockCourse:
 * a folder rebuild commits a course's outline and graph only under its
 * course lock), the course and the graph are read as one state, and no
 * second read is needed. */
export async function readLessonAnchor(
  { ownerId, courseId, lessonId }: { ownerId: string; courseId: string; lessonId: string },
  db?: DbOrTx,
): Promise<LessonAnchor> {
  const course = await getCourse(courseId, ownerId, db);
  if (!course) throw new ContextError(`course ${courseId} not found for owner`);
  const lesson = course.lessons.find((entry) => entry.id === lessonId);
  if (!lesson) throw new ContextError(`lesson ${lessonId} not found in course ${courseId}`);
  const graphId = course.graphId;
  const topicId = lesson.topicId;
  if (!graphId || !topicId) throw new ContextError(`lesson ${lessonId} has no knowledge-graph anchor`);
  const graph = await resolveCourseTopicGraph(graphId, ownerId, db);
  if (!graph) throw new ContextError(`graph ${graphId} not found for course ${courseId}`);
  const topic = graph.topics.find((entry) => entry.topicId === topicId);
  if (isMaterialGraphId(graphId) && lesson.status === "generated" && taughtNowhere(graph, lesson, Boolean(topic))) {
    return { course, lesson, graphId, graph, topic: historicalTopic(lesson, topicId), historical: true };
  }
  if (!topic) throw new ContextError(`topic ${topicId} not found in graph ${graphId}`);
  if (isMaterialGraphId(graphId) && staleTopicAnchor(graph, lesson)) {
    throw new ContextError(`lesson ${lessonId} is anchored to ${topicId}, but its first concept is taught elsewhere in graph ${graphId}`);
  }
  return { course, lesson, graphId, graph, topic };
}

/** Every concept the lesson teaches left the graph (or, for a lesson anchored
 * by its topic alone, such as an older remediation lesson, its topic did): a
 * folder rebuild keeps a generated lesson then (folder-course-reconcile.ts),
 * on its old topic, which the graph may no longer have or may now use for
 * other concepts. */
function taughtNowhere(graph: TopicGraph, lesson: Pick<Lesson, "conceptIds">, topicPresent: boolean): boolean {
  const conceptIds = lesson.conceptIds ?? [];
  if (conceptIds.length === 0) return !topicPresent;
  const present = new Set(graph.topics.flatMap((entry) => entry.conceptIds.map((concept) => concept.conceptId)));
  return !conceptIds.some((conceptId) => present.has(conceptId));
}

/** The topic of a lesson kept after its concepts left the graph, as the lesson
 * itself shows it: its title, and no concepts of the graph. The jobs after it
 * still record its quiz evidence by concept and decide the next step (no
 * remediation can be taught from a concept that is gone). */
function historicalTopic(lesson: Lesson, topicId: string): TopicNode {
  return {
    topicId,
    name: lesson.title,
    nameZh: null,
    defaultOrder: 0,
    conceptIds: [],
    successors: [],
    prereqTopics: [],
    isRoot: false,
  };
}

/** A lesson's topic follows its first concept still in the graph (as folder
 * reconciliation re-anchors it; outlines are planned the same way). True when
 * the lesson's topic does not hold that concept: the lesson was read before a
 * rebuild re-anchored it, and the graph after. A lesson anchored by its topic
 * alone, or whose concepts all left the graph, is never stale here. Only
 * material graphs re-anchor lessons, so only they are checked: an older
 * outline on a library or generated graph may not follow the rule, and
 * nothing there moves it. */
export function staleTopicAnchor(graph: TopicGraph, lesson: Pick<Lesson, "topicId" | "conceptIds">): boolean {
  const present = new Set(graph.topics.flatMap((entry) => entry.conceptIds.map((concept) => concept.conceptId)));
  const first = (lesson.conceptIds ?? []).find((conceptId) => present.has(conceptId));
  if (first === undefined) return false;
  const anchor = graph.topics.find((entry) => entry.topicId === lesson.topicId);
  return !anchor?.conceptIds.some((concept) => concept.conceptId === first);
}
