import { NextResponse } from "next/server";
import { cacheReadinessCheck } from "@primoria/contracts/readiness-cache";
import { checkKnowledgeGraphHealth, type KnowledgeGraphHealth } from "../knowledge-graph/health";
import { getKnowledgeGraphPool } from "../knowledge-graph/search";
import {
  checkJobQueueHealth,
  getQueueStallThresholdSeconds,
  type JobQueueHealth,
} from "../courses/job-queue-health";

function emptyJobs(): JobQueueHealth {
  return {
    status: "unknown",
    stallThresholdSeconds: getQueueStallThresholdSeconds(),
    queues: {},
    warnings: [],
  };
}

/** Ready = database reachable, knowledge graph seeded, and no job queue
 * stalled. Jobs and the tutor run inside this app, so there is no separate
 * worker or agent process to probe. */
export function readinessHttpStatus(health: KnowledgeGraphHealth, jobs: JobQueueHealth) {
  return health.status === "ok" && jobs.status === "ok" ? 200 : 503;
}

async function checkDatabaseReadiness() {
  let health: KnowledgeGraphHealth;
  let jobs = emptyJobs();
  try {
    const pool = getKnowledgeGraphPool();
    const query = async (text: string, params?: unknown[]) => pool.query(text, params as never[]);
    health = await checkKnowledgeGraphHealth(query);
    if (health.database === "ok") jobs = await checkJobQueueHealth(query);
  } catch (error) {
    console.error(JSON.stringify({ ts: new Date().toISOString(), level: "error", message: "readiness check failed", error: String(error) }));
    health = { status: "unhealthy", database: "unavailable", kg: { schema: "unknown", embeddings: "unknown", modelVersion: null } };
  }
  return { health, jobs };
}

const cachedDatabaseReadiness = cacheReadinessCheck(checkDatabaseReadiness,
  ({ health, jobs }) => health.status === "ok" && jobs.status === "ok", 30_000);

export async function readinessResponse(request?: Request) {
  const startedAt = Date.now();
  const { health, jobs } = await cachedDatabaseReadiness();
  const httpStatus = readinessHttpStatus(health, jobs);
  const ready = httpStatus === 200;
  const status = ready ? "ok" : "unhealthy";
  const requestId = request?.headers.get("x-request-id") ?? null;
  const body = { ...health, status, jobs, requestId, durationMs: Date.now() - startedAt };
  if (!ready) console.warn(JSON.stringify({ ts: new Date().toISOString(), level: "warn", message: "service not ready", ...body }));
  return NextResponse.json(body, { status: httpStatus, headers: { "Cache-Control": "no-store" } });
}
