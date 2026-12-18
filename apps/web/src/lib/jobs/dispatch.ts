import { after, NextResponse } from "next/server";
import type { JobQueueName } from "../courses/job-queue-health";
import { internalAuthorizationHeader } from "../internal/auth";
import { isInsideExecutor } from "./context";
import { jobLog } from "./log";

// Starting background work: an enqueue "kicks" the executor route, which
// answers 202 and processes jobs after responding. A lost kick is not fatal —
// Supabase Cron's per-minute tick finds queued work nobody claimed and sweeps.

export const JOB_RUN_PATH = "/api/internal/jobs/run";
export const JOB_SWEEP_PATH = "/api/internal/jobs/sweep";
const KICK_TIMEOUT_MS = 10_000;

function withScheme(host: string) {
  return /^https?:\/\//i.test(host) ? host : `https://${host}`;
}

/** Base URL this deployment reaches itself on. On Vercel, previews call their
 * own deployment URL and production its public domain (deployment URLs sit
 * behind Vercel deployment protection). Anywhere else the server calls itself
 * over loopback: APP_BASE_URL there is the public URL, which a dev server or a
 * container behind a proxy may not be reachable on. */
export function getInternalBaseUrl(): string {
  const explicit = process.env.PRIMORIA_INTERNAL_BASE_URL?.trim();
  if (explicit) return explicit.replace(/\/$/, "");
  if (process.env.VERCEL === "1") {
    if (process.env.VERCEL_ENV === "preview" && process.env.VERCEL_URL) return withScheme(process.env.VERCEL_URL);
    const app = process.env.APP_BASE_URL?.trim() || process.env.VERCEL_PROJECT_PRODUCTION_URL?.trim();
    if (app) return withScheme(app).replace(/\/$/, "");
    if (process.env.VERCEL_URL) return withScheme(process.env.VERCEL_URL);
  }
  return `http://127.0.0.1:${process.env.PORT?.trim() || "3000"}`;
}

export function internalRequestHeaders(): Record<string, string> {
  const headers: Record<string, string> = {
    authorization: internalAuthorizationHeader(),
    "content-type": "application/json",
  };
  const bypass = process.env.VERCEL_AUTOMATION_BYPASS_SECRET?.trim();
  if (bypass) headers["x-vercel-protection-bypass"] = bypass;
  return headers;
}

/** PRIMORIA_JOB_DISPATCH=off: this deployment or checkout runs no background
 * jobs (a preview or a dev machine on the shared database). Enqueues do not
 * kick, the executor routes refuse work and the local cron does not sweep;
 * the production executor runs the jobs. */
export function isJobDispatchEnabled() {
  return process.env.PRIMORIA_JOB_DISPATCH !== "off";
}

/** The executor routes' answer while dispatch is off: nothing is scheduled. */
export function jobDispatchDisabledResponse() {
  return NextResponse.json({ accepted: false, reason: "job_dispatch_disabled" }, { status: 503, headers: { "Cache-Control": "no-store" } });
}

/** POST the executor route. Resolves true when it accepted the kick. Never
 * throws: a failed kick is logged and left to the cron safety net. */
export async function kickJobRunner(input: { queue?: JobQueueName; reason: string }): Promise<boolean> {
  if (!isJobDispatchEnabled()) return false;
  try {
    const response = await fetch(`${getInternalBaseUrl()}${JOB_RUN_PATH}`, {
      method: "POST",
      headers: internalRequestHeaders(),
      body: JSON.stringify({ queue: input.queue, reason: input.reason }),
      cache: "no-store",
      signal: AbortSignal.timeout(KICK_TIMEOUT_MS),
    });
    // The body is not needed; release the socket.
    await response.body?.cancel().catch(() => undefined);
    if (response.status === 202) return true;
    jobLog("warn", "executor kick rejected", { queue: input.queue, reason: input.reason, status: response.status });
    return false;
  } catch (error) {
    const cause = error instanceof Error && error.cause && typeof error.cause === "object" ? (error.cause as { code?: unknown }).code : undefined;
    jobLog("warn", "executor kick failed", {
      queue: input.queue,
      reason: input.reason,
      errorName: error instanceof Error ? error.name : "unknown_error",
      errorCode: typeof cause === "string" ? cause : undefined,
    });
    return false;
  }
}

/** Ask for a job run once the current request has responded (so the enqueuing
 * transaction has committed). Inside an executor slice it does nothing: that
 * slice claims the new job itself or hands over. Outside any request (scripts,
 * tests) it does nothing either; the cron tick picks the job up. */
export function scheduleJobRun(queue: JobQueueName, reason: string): void {
  if (!isJobDispatchEnabled() || isInsideExecutor()) return;
  try {
    after(() => kickJobRunner({ queue, reason }));
  } catch {
    // after() throws outside a request scope.
  }
}
