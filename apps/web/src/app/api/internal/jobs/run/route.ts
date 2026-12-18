import { after, NextResponse } from "next/server";
import { authenticateInternalRequest, internalNotFound } from "@/lib/internal/auth";
import { isJobQueueName } from "@/lib/jobs/handlers";
import { isJobDispatchEnabled, jobDispatchDisabledResponse } from "@/lib/jobs/dispatch";
import { createSliceBudget } from "@/lib/jobs/executor";
import { runExecutorInvocation } from "@/lib/jobs/invocation";
import { parseRequestStart, REQUEST_START_HEADER } from "@/lib/runtime/request-budget";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 300;

const MAX_BODY_BYTES = 1_024;

async function readKick(request: Request): Promise<{ queue?: unknown; reason?: unknown }> {
  const text = await request.text().catch(() => "");
  if (!text || text.length > MAX_BODY_BYTES) return {};
  try {
    const parsed = JSON.parse(text) as unknown;
    return parsed && typeof parsed === "object" ? (parsed as { queue?: unknown; reason?: unknown }) : {};
  } catch {
    return {};
  }
}

/** Executor kick: accepted at once, jobs run after the response. */
export async function POST(request: Request) {
  if (!authenticateInternalRequest(request)) return internalNotFound();
  if (!isJobDispatchEnabled()) return jobDispatchDisabledResponse();
  const budget = createSliceBudget({ startedAt: parseRequestStart(request.headers.get(REQUEST_START_HEADER)) });
  const kick = await readKick(request);
  const preferredQueue = isJobQueueName(kick.queue) ? kick.queue : undefined;
  const reason = typeof kick.reason === "string" ? kick.reason.slice(0, 64) : "kick";
  after(() => runExecutorInvocation({ budget, reason, preferredQueue }));
  return NextResponse.json({ accepted: true }, { status: 202, headers: { "Cache-Control": "no-store" } });
}
