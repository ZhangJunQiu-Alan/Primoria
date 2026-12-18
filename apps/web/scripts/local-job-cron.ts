#!/usr/bin/env tsx
// Local stand-in for Supabase Cron + Vercel Cron: POST the sweep route on an
// interval so stuck jobs are recovered while developing, exactly as in
// production. Enqueues still kick the executor directly; this is only the
// safety net. Usage: pnpm --filter @primoria/web jobs:cron [--once]
import { loadLocalEnv } from "./load-local-env";

loadLocalEnv();

const intervalMs = Math.max(5_000, Number(process.env.PRIMORIA_LOCAL_CRON_INTERVAL_MS ?? 60_000) || 60_000);
const once = process.argv.includes("--once");
const controller = new AbortController();

function log(message: string, fields: Record<string, unknown> = {}) {
  console.log(JSON.stringify({ ts: new Date().toISOString(), scope: "local-job-cron", message, ...fields }));
}

async function tick() {
  const { getInternalBaseUrl, internalRequestHeaders, JOB_SWEEP_PATH } = await import("../src/lib/jobs/dispatch");
  const url = `${getInternalBaseUrl()}${JOB_SWEEP_PATH}`;
  try {
    const response = await fetch(url, {
      method: "POST",
      headers: internalRequestHeaders(),
      body: JSON.stringify({ source: "local-cron" }),
      signal: AbortSignal.timeout(10_000),
    });
    await response.body?.cancel().catch(() => undefined);
    log("sweep requested", { status: response.status });
  } catch (error) {
    log("sweep request failed", { errorName: error instanceof Error ? error.name : "unknown_error" });
  }
}

async function main() {
  const { isJobDispatchEnabled } = await import("../src/lib/jobs/dispatch");
  if (!isJobDispatchEnabled()) {
    // A checkout on the shared database leaves its jobs to production.
    log("job dispatch is off (PRIMORIA_JOB_DISPATCH=off): not sweeping");
    return;
  }
  for (const signal of ["SIGINT", "SIGTERM"] as const) process.on(signal, () => controller.abort());
  log("started", { intervalMs, once });
  do {
    await tick();
    if (once) break;
    await new Promise<void>((resolve) => {
      const timer = setTimeout(resolve, intervalMs);
      controller.signal.addEventListener("abort", () => {
        clearTimeout(timer);
        resolve();
      }, { once: true });
    });
  } while (!controller.signal.aborted);
  log("stopped");
}

void main();
