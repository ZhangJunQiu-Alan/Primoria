import { loadLocalEnv } from "./load-local-env";

loadLocalEnv();

// Operational recovery entry point: puts failed jobs back into the queue so
// the executor picks them up again, without hand-written SQL. Run it from the
// repository root (`pnpm jobs:requeue-failed`) to use the database the app
// uses (.env.supabase when present).
//
// Usage:
//   pnpm jobs:requeue-failed                               # every supported queue
//   pnpm jobs:requeue-failed lesson-generation             # one queue
//   pnpm jobs:requeue-failed extractor <jobId>             # one job

async function main() {
  const { REQUEUE_QUEUES, isRequeueQueue, requeueFailedJobs } = await import("../src/lib/jobs/requeue-failed");
  const { closeDb } = await import("../src/lib/db/client");
  const [queueArg, jobId] = process.argv.slice(2);
  if (queueArg && !isRequeueQueue(queueArg)) {
    console.error(`Unknown queue "${queueArg}". Expected one of: ${REQUEUE_QUEUES.join(", ")}`);
    process.exit(1);
  }
  if (jobId && !queueArg) {
    console.error("A job id requires a queue name.");
    process.exit(1);
  }
  const selected = queueArg && isRequeueQueue(queueArg) ? [queueArg] : [...REQUEUE_QUEUES];
  for (const queue of selected) {
    const ids = await requeueFailedJobs(queue, jobId);
    console.log(`${queue}: requeued ${ids.length} failed job(s)${ids.length ? ` — ${ids.join(", ")}` : ""}`);
  }
  await closeDb();
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
