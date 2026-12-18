import { and, eq } from "drizzle-orm";

import { createUtilityModel } from "../ai/deepagent/model";
import { getDb, type DbOrTx } from "../db/client";
import { materialTopicGraphs, type LearningMaterialRow } from "../db/schema";
import type { TopicGraph } from "../knowledge-graph/topic-graph";
import {
  buildMaterialDigest,
  buildMaterialGraphUserPrompt,
  MATERIAL_GRAPH_SYSTEM_PROMPT,
  materialGraphId,
  parseMaterialGraph,
  toMaterialTopicGraph,
} from "./material-graph";
import { listMaterialChunks } from "./store";
import type { MaterialChunkRef } from "./types";

// Reuse-or-build for owner-private material graphs. Unlike gen_* graphs
// (shared by normalized topic across users), a row here is keyed by owner +
// material set and is only ever read back with the same owner id.

export const MATERIAL_GRAPH_TIMEOUT_MS = 120_000;

export type MaterialGraphRecord = {
  graphId: string;
  ownerId: string;
  materialIds: string[];
  /** Set for a subject folder's assembled graph. */
  folderId?: string | null;
  title: string;
  language: string | null;
  graph: TopicGraph;
  conceptSources: Record<string, MaterialChunkRef[]>;
};

export type MaterialGraphModelInvoker = (input: { system: string; user: string; signal?: AbortSignal }) => Promise<string>;

export const defaultMaterialGraphInvoker: MaterialGraphModelInvoker = async ({ system, user, signal }) => {
  const model = createUtilityModel({}, { maxTokens: 8192, timeoutMs: MATERIAL_GRAPH_TIMEOUT_MS });
  const response = await model.invoke(
    [
      { role: "system", content: system },
      { role: "user", content: user },
    ],
    { signal },
  );
  return typeof response.content === "string" ? response.content : JSON.stringify(response.content);
};

function toRecord(row: typeof materialTopicGraphs.$inferSelect): MaterialGraphRecord {
  return {
    graphId: row.graphId,
    ownerId: row.ownerId,
    materialIds: row.materialIds,
    folderId: row.folderId,
    title: row.title,
    language: row.language,
    graph: row.graph as TopicGraph,
    conceptSources: (row.conceptSources ?? {}) as Record<string, MaterialChunkRef[]>,
  };
}

export async function getMaterialGraph(graphId: string, ownerId: string, db: DbOrTx = getDb()): Promise<MaterialGraphRecord | null> {
  const rows = await db
    .select()
    .from(materialTopicGraphs)
    .where(and(eq(materialTopicGraphs.graphId, graphId), eq(materialTopicGraphs.ownerId, ownerId)))
    .limit(1);
  return rows[0] ? toRecord(rows[0]) : null;
}

export type MaterialGraphResult = { record: MaterialGraphRecord; created: boolean };

/** A material-set graph ready to save: the one saved already (draft null), or
 * the model's new one. */
export type PreparedMaterialGraph = { graphId: string; ownerId: string; draft: MaterialGraphRecord | null };

/** The model call, outside any transaction (it can take minutes). Null when
 * the model cannot produce a grounded, teachable graph. */
export async function prepareMaterialGraph(
  input: { ownerId: string; materials: LearningMaterialRow[]; language: "zh" | "en" },
  invokeModel: MaterialGraphModelInvoker = defaultMaterialGraphInvoker,
  timeoutMs = MATERIAL_GRAPH_TIMEOUT_MS,
): Promise<PreparedMaterialGraph | null> {
  const { ownerId, materials, language } = input;
  const materialIds = materials.map((material) => material.id);
  const graphId = materialGraphId(ownerId, materialIds);

  if (await getMaterialGraph(graphId, ownerId)) return { graphId, ownerId, draft: null };

  const chunks = await listMaterialChunks(ownerId, materialIds);
  const digest = buildMaterialDigest(materials.map((material) => ({ id: material.id, title: material.title })), chunks);
  if (digest.refsByIndex.length === 0) return null;

  const controller = new AbortController();
  let timeout: ReturnType<typeof setTimeout> | undefined;
  let text: string;
  try {
    text = await Promise.race([
      invokeModel({ system: MATERIAL_GRAPH_SYSTEM_PROMPT, user: buildMaterialGraphUserPrompt(digest, language), signal: controller.signal }),
      new Promise<never>((_, reject) => {
        timeout = setTimeout(() => {
          controller.abort();
          reject(new Error(`Material graph timed out after ${timeoutMs}ms.`));
        }, timeoutMs);
      }),
    ]);
  } catch (error) {
    console.warn("[material-graph] generation failed:", error instanceof Error ? error.message : error);
    return null;
  } finally {
    if (timeout) clearTimeout(timeout);
  }

  const raw = parseMaterialGraph(text, digest.refsByIndex);
  if (!raw) {
    console.warn(`[material-graph] model output was not a grounded graph (graph=${graphId})`);
    return null;
  }
  const { graph, conceptSources } = toMaterialTopicGraph(raw, graphId);
  return {
    graphId,
    ownerId,
    draft: { graphId, ownerId, materialIds, folderId: null, title: graph.subject, language, graph, conceptSources },
  };
}

/** Save a prepared graph in the caller's transaction, which holds its files
 * (lockMaterialSet): the graph saved meanwhile for the same owner + material
 * set wins. Null when the graph it was to reuse is gone. */
export async function saveMaterialGraph(db: DbOrTx, prepared: PreparedMaterialGraph): Promise<MaterialGraphResult | null> {
  const existing = await getMaterialGraph(prepared.graphId, prepared.ownerId, db);
  if (existing) return { record: existing, created: false };
  const draft = prepared.draft;
  if (!draft) return null;

  const now = new Date();
  const [inserted] = await db
    .insert(materialTopicGraphs)
    .values({
      graphId: draft.graphId,
      ownerId: draft.ownerId,
      materialIds: draft.materialIds,
      title: draft.title,
      language: draft.language,
      graph: draft.graph,
      conceptSources: draft.conceptSources,
      createdAt: now,
      updatedAt: now,
    })
    .onConflictDoNothing({ target: materialTopicGraphs.graphId })
    .returning();
  if (inserted) return { record: toRecord(inserted), created: true };

  const raced = await getMaterialGraph(draft.graphId, draft.ownerId, db);
  if (!raced) throw new Error("material graph insert conflicted without a readable row");
  return { record: raced, created: false };
}
