import { after, NextResponse } from "next/server";
import { authenticateInternalRequest, internalNotFound } from "@/lib/internal/auth";
import { isJobDispatchEnabled, jobDispatchDisabledResponse } from "@/lib/jobs/dispatch";
import { createSliceBudget } from "@/lib/jobs/executor";
import { runExecutorInvocation } from "@/lib/jobs/invocation";
import { parseRequestStart, REQUEST_START_HEADER } from "@/lib/runtime/request-budget";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 300;

// Safety net and upkeep. Called by Supabase Cron (POST, only when work looks
// stuck) and by Vercel Cron (GET, daily, with CRON_SECRET).
function sweep(request: Request, source: string) {
  if (!authenticateInternalRequest(request, { allowVercelCron: true })) return internalNotFound();
  if (!isJobDispatchEnabled()) return jobDispatchDisabledResponse();
  const budget = createSliceBudget({ startedAt: parseRequestStart(request.headers.get(REQUEST_START_HEADER)) });
  after(() => runExecutorInvocation({ budget, reason: source, maintenance: true }));
  return NextResponse.json({ accepted: true }, { status: 202, headers: { "Cache-Control": "no-store" } });
}

export async function GET(request: Request) {
  return sweep(request, "cron:daily");
}

export async function POST(request: Request) {
  return sweep(request, "cron:tick");
}
