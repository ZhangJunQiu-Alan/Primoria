import { NextResponse } from "next/server";

import { requireAuthUser } from "@/lib/auth/guard";
import { getOnboardingCourseId } from "@/lib/learner-profile/onboarding-course";
import { buildOnboardingCourseIfReady } from "@/lib/learner-profile/onboarding-course-readiness";
import { getLearnerOnboardingState } from "@/lib/learner-profile/store";
import { runAfterResponse } from "@/lib/runtime/background";
import { withRequestBudget } from "@/lib/runtime/request-budget";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
// Model calls and after() work run inside this invocation (Vercel Hobby cap).
export const maxDuration = 300;

async function handleGet() {
  const { denied, user } = await requireAuthUser();
  if (denied) return denied;
  if (!user) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });

  const state = await getLearnerOnboardingState(user.id);
  const courseId = await getOnboardingCourseId(user.id, state.profile);
  if (!courseId && state.profile?.factsIntakeStatus === "failed") {
    runAfterResponse("onboarding.course_build_after_failed_intake", () =>
      buildOnboardingCourseIfReady(user.id, state.profile),
    );
  }
  return NextResponse.json({ ...state, courseId });
}

// Model and media calls clamp to the time left in this invocation.
export const GET = withRequestBudget(handleGet);
