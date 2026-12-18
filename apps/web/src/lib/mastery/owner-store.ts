import { and, eq, sql } from "drizzle-orm";
import { getDb, hasDatabaseUrl, type DbOrTx } from "../db/client";
import { generatedConceptMastery, userConceptMastery } from "../db/schema";
import { isMaterialGraphId } from "../materials/types";
import type { ConceptMastery, MasteryStatus } from "./store";

/** Concepts of generated graphs (gen_* topic graphs, owner-private mat_*
 * material graphs) are not in the library KG table that user_concept_mastery
 * references, so their mastery has its own table with identical columns.
 * "gen_" is GENERATED_GRAPH_PREFIX (knowledge-graph/generated-graph.ts, which
 * this store does not import to stay free of the model client). */
export function masteryTableFor(graphId: string): typeof userConceptMastery {
  const generated = graphId.startsWith("gen_") || isMaterialGraphId(graphId);
  return (generated ? generatedConceptMastery : userConceptMastery) as typeof userConceptMastery;
}

/** Every writer of a learner's mastery (lesson progress, folder quizzes) takes
 * this lock inside its transaction before reading the current state, so two
 * writers never compute from the same old snapshot. Take it after the
 * writer's own row locks (job fence, folder, session). */
export async function lockOwnerMastery(tx: DbOrTx, ownerId: string): Promise<void> {
  await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended(${`primoria:mastery:${ownerId}`}, 0))`);
}

// Owner-scoped concept-mastery access for the learning-progress worker, which
// runs with an explicit ownerId and has no request session (the session-scoped
// reads in ./store.ts cannot be used there). Backed by the Drizzle/postgres
// client like the rest of the job system.

export async function listConceptMasteryByOwner(ownerId: string, graphId: string, db: DbOrTx = getDb()): Promise<ConceptMastery[]> {
  if (!ownerId || !hasDatabaseUrl()) return [];
  const table = masteryTableFor(graphId);
  const rows = await db
    .select()
    .from(table)
    .where(and(eq(table.ownerId, ownerId), eq(table.graphId, graphId)));
  return rows.map((row) => ({
    graphId: row.graphId,
    conceptId: row.conceptId,
    status: row.status as MasteryStatus,
    score: row.score === null ? null : Number(row.score),
    updatedAt: row.updatedAt.getTime(),
  }));
}

export async function upsertConceptMasteryByOwner(
  ownerId: string,
  graphId: string,
  conceptId: string,
  status: MasteryStatus,
  score: number | null = null,
  db: DbOrTx = getDb(),
): Promise<void> {
  if (!ownerId || !hasDatabaseUrl()) return;
  const now = new Date();
  const table = masteryTableFor(graphId);
  await db
    .insert(table)
    .values({ ownerId, graphId, conceptId, status, score, updatedAt: now })
    .onConflictDoUpdate({
      target: [table.ownerId, table.graphId, table.conceptId],
      set: { status, score, updatedAt: now },
    });
}
