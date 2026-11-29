import { writeFile } from "node:fs/promises";
import { sql } from "drizzle-orm";
import { getDb } from "../db/client";
import { workerHeartbeats } from "../db/schema";
import type { JobQueueName } from "./job-queue-health";
import { startWorkerTimer } from "./worker-polling";

const HEARTBEAT_FILE = "/tmp/primoria-worker-ready";
const WRITE_INTERVAL_MS = 10_000;

export function startWorkerHeartbeat(workerTypes: JobQueueName[], workerId: string, onError: (error: unknown) => void) {
  return startWorkerTimer(async () => {
    const timestamp = new Date();
    await getDb()
      .insert(workerHeartbeats)
      .values(workerTypes.map((workerType) => ({ workerType, workerId, heartbeatAt: sql`now()`, updatedAt: sql`now()` })))
      .onConflictDoUpdate({
        target: workerHeartbeats.workerType,
        set: { workerId, heartbeatAt: sql`now()`, updatedAt: sql`now()` },
      });
    await writeFile(HEARTBEAT_FILE, timestamp.toISOString(), { mode: 0o600 });
  }, WRITE_INTERVAL_MS, onError);
}
