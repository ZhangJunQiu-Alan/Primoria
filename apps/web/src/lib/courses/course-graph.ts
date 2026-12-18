import { GENERATED_GRAPH_PREFIX, getGeneratedGraphById } from "../knowledge-graph/generated-graph";
import { getTopicGraph, type TopicGraph } from "../knowledge-graph/topic-graph";
import { getMaterialGraph } from "../materials/material-graph-store";
import { isMaterialGraphId } from "../materials/types";
import type { DbOrTx } from "../db/client";

// The one place a course's graphId resolves to its TopicGraph: static library
// graphs, cross-user gen_* graphs, and owner-private mat_* graphs. mat_* graphs
// resolve only for their owner — a null owner (or another owner) reads as missing.
// Inside a transaction, pass it: a second pool connection taken while the
// transaction holds one can wait forever on a small pool.
export async function resolveCourseTopicGraph(graphId: string, ownerId: string | null | undefined, db?: DbOrTx): Promise<TopicGraph | null> {
  if (isMaterialGraphId(graphId)) {
    if (!ownerId) return null;
    return (await getMaterialGraph(graphId, ownerId, db))?.graph ?? null;
  }
  if (graphId.startsWith(GENERATED_GRAPH_PREFIX)) return getGeneratedGraphById(graphId, db);
  try {
    return getTopicGraph(graphId);
  } catch {
    return null;
  }
}
