import { and, eq, inArray } from "drizzle-orm";

import type { DbOrTx } from "../db/client";
import { courses, learningMaterials, materialTopicGraphs } from "../db/schema";
import { isMaterialGraphId } from "./types";

type TeachableFields = { graph: { topics: unknown[] }; materialIds: string[] };
type FolderGraphFields = TeachableFields & {
  ownerId: string;
  folderId?: string | null;
  conceptSources: Record<string, { materialId: string }[]>;
};

/** A graph that lessons can be planned and generated from, by its own
 * fields: it has topics and materials behind it. The folder graph kept after
 * the folder's last lecture went (for generated lessons to resolve) has no
 * materials. See folderGraphTeachable for the check against the folder. */
export function isTeachableFolderGraph(record: TeachableFields | null | undefined): boolean {
  return Boolean(record && record.graph.topics.length > 0 && record.materialIds.length > 0);
}

/** Whether lessons can still be planned and generated from a material
 * graph: isTeachableFolderGraph, and a file behind it. For a folder's graph
 * that is a ready lecture of that folder: a graph kept by the previous
 * runtime after the last lecture went still lists that lecture (deleted, or
 * made a reference), so its fields alone cannot tell. A graph with no folder
 * (a hand-picked material set, or a folder graph a course kept when its
 * folder was deleted) needs a file its concepts are sourced from
 * (conceptSources) to still exist, whatever its folder, role or KG status
 * now: such files cannot be deleted while a course runs on the graph, but a
 * graph detached by the previous runtime may still list a lecture deleted
 * before, next to a reference that sources nothing (deleteFolder now retires
 * a graph that teaches nothing before detaching it). Read under the folder's
 * graph lock (lockFolderGraphs) where the answer must hold for the rest of
 * the transaction. */
export async function folderGraphTeachable(db: DbOrTx, record: FolderGraphFields | null | undefined): Promise<boolean> {
  if (!record || !isTeachableFolderGraph(record)) return false;
  const sources = record.folderId
    ? record.materialIds
    : [...new Set(Object.values(record.conceptSources).flatMap((refs) => refs.map((ref) => ref.materialId)))];
  if (sources.length === 0) return false;
  const [source] = await db
    .select({ id: learningMaterials.id })
    .from(learningMaterials)
    .where(and(
      eq(learningMaterials.ownerId, record.ownerId),
      inArray(learningMaterials.id, sources),
      ...(record.folderId
        ? [eq(learningMaterials.folderId, record.folderId), eq(learningMaterials.role, "lecture"), eq(learningMaterials.kgStatus, "ready")]
        : []),
    ))
    .limit(1);
  return Boolean(source);
}

/** Whether a lesson of this course not generated yet can still be generated
 * from the course's graph: folderGraphTeachable for a material graph (false
 * when that graph is gone); library and generated graphs always answer true
 * here (and a missing course too: its callers report that themselves). */
export async function courseGraphTeachable(db: DbOrTx, input: { courseId: string; ownerId: string }): Promise<boolean> {
  const [course] = await db
    .select({ graphId: courses.graphId })
    .from(courses)
    .where(and(eq(courses.id, input.courseId), eq(courses.ownerId, input.ownerId)));
  if (!course || !isMaterialGraphId(course.graphId)) return true;
  const [row] = await db
    .select({
      ownerId: materialTopicGraphs.ownerId,
      folderId: materialTopicGraphs.folderId,
      materialIds: materialTopicGraphs.materialIds,
      graph: materialTopicGraphs.graph,
      conceptSources: materialTopicGraphs.conceptSources,
    })
    .from(materialTopicGraphs)
    .where(and(eq(materialTopicGraphs.graphId, course.graphId!), eq(materialTopicGraphs.ownerId, input.ownerId)));
  if (!row) return false;
  return folderGraphTeachable(db, {
    ...row,
    graph: row.graph as { topics: unknown[] },
    conceptSources: (row.conceptSources ?? {}) as Record<string, { materialId: string }[]>,
  });
}
