import { and, eq, sql } from "drizzle-orm";

import { getDb } from "../db/client";
import { materialTopicGraphs } from "../db/schema";
import { reconcileFolderCourses } from "./folder-course-reconcile";
import { rebuildFolderGraph } from "./folder-graph-store";
import { folderGraphTeachable } from "./folder-graph-teachable";
import { lockFolderGraphs } from "./lecture-kg-jobs";
import { getMaterialGraph } from "./material-graph-store";

// The previous runtime kept a material graph and its courses' whole outline
// when the files behind the graph went (the last lecture deleted, or made a
// reference, or a detached graph's sources deleted). Nothing can be generated
// from such a graph, so its lessons not written yet stay unfinished for good,
// and the course would never read as complete. This retires such graphs as a
// deletion retires one now: the lessons not written yet go, a course left
// with none goes, and the graph is kept (its file list emptied) only while a
// course still has generated lessons on it. Run by the sweep's upkeep.

type Candidate = { graphId: string; ownerId: string; folderId: string | null };

/** Graphs with a course and a file list that teach nothing (the SQL form of
 * folderGraphTeachable, which each candidate is checked against again). */
async function listCandidates(limit: number): Promise<Candidate[]> {
  const rows = await getDb().execute(sql`
    select g.graph_id as "graphId", g.owner_id as "ownerId", g.folder_id as "folderId"
    from material_topic_graphs g
    where jsonb_array_length(g.material_ids) > 0
      and exists (select 1 from courses c where c.owner_id = g.owner_id and c.graph_id = g.graph_id)
      and (
        jsonb_array_length(coalesce(g.graph->'topics', '[]'::jsonb)) = 0
        or not exists (
          select 1 from learning_materials m
          where m.owner_id = g.owner_id
            and (
              (g.folder_id is not null and m.folder_id = g.folder_id and m.role = 'lecture' and m.kg_status = 'ready'
                and g.material_ids ? m.id)
              or (g.folder_id is null and m.id in (
                select ref->>'materialId'
                from jsonb_each(coalesce(g.concept_sources, '{}'::jsonb)) as source(concept, refs),
                     jsonb_array_elements(source.refs) as ref))
            )
        )
      )
    order by g.graph_id
    limit ${limit}
  `);
  return (Array.isArray(rows) ? rows : ((rows as { rows?: unknown[] }).rows ?? [])) as Candidate[];
}

/** Retire one graph if it still teaches nothing under its locks (a folder's
 * graph lock, then its courses, as a rebuild takes them). */
async function retireGraph({ graphId, ownerId, folderId }: Candidate): Promise<boolean> {
  return getDb().transaction(async (tx) => {
    if (folderId) await lockFolderGraphs(tx, [folderId]);
    const record = await getMaterialGraph(graphId, ownerId, tx);
    if (!record || (record.folderId ?? null) !== folderId || (await folderGraphTeachable(tx, record))) return false;
    if (folderId) {
      await rebuildFolderGraph(ownerId, folderId, tx);
      return true;
    }
    const { remaining } = await reconcileFolderCourses(tx, ownerId, { ...record.graph, graphId, topics: [], conceptEdges: [] });
    const where = and(eq(materialTopicGraphs.ownerId, ownerId), eq(materialTopicGraphs.graphId, graphId));
    if (remaining.length === 0) await tx.delete(materialTopicGraphs).where(where);
    else await tx.update(materialTopicGraphs).set({ materialIds: [], updatedAt: new Date() }).where(where);
    return true;
  });
}

/** Retire up to `limit` graphs that teach nothing, each started only while
 * `canStart()` allows. `done`: none is left (a full batch, or one cut short,
 * may have more). */
export async function retireUnteachableMaterialGraphs({
  limit = 50,
  canStart = () => true,
}: { limit?: number; canStart?: () => boolean } = {}): Promise<{ retired: number; done: boolean }> {
  const candidates = await listCandidates(limit);
  let retired = 0;
  for (const candidate of candidates) {
    if (!canStart()) return { retired, done: false };
    if (await retireGraph(candidate)) retired += 1;
  }
  return { retired, done: candidates.length < limit };
}
