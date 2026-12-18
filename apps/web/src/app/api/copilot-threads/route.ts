import { NextResponse } from "next/server";
import { z } from "zod";
import { getOptionalAuthUser, requireConfiguredAuthUser } from "@/lib/auth/guard";
import { CopilotHistoryConflictError, listCopilotThreads, upsertCopilotThread } from "@/lib/copilot/thread-repository";

const ThreadSchema = z.object({
  id: z.string(),
  title: z.string().default("New tutor chat"),
  preview: z.string().optional(),
  messageCount: z.number().int().min(0).default(0),
  createdAt: z.number().int(),
  updatedAt: z.number().int(),
});

export async function GET() {
  const { denied, user } = await getOptionalAuthUser("copilot-threads");
  if (denied) return denied;
  if (!user) return NextResponse.json({ threads: [] });
  return NextResponse.json({ threads: await listCopilotThreads(user.id) });
}

export async function POST(request: Request) {
  const { denied, user } = await requireConfiguredAuthUser("copilot-threads");
  if (denied) return denied;
  if (!user) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  const body = ThreadSchema.parse(await request.json());
  try {
    await upsertCopilotThread(user.id, body);
  } catch (error) {
    if (error instanceof CopilotHistoryConflictError) return NextResponse.json({ error: error.message, code: "conflict" }, { status: 409 });
    throw error;
  }
  return NextResponse.json({ ok: true });
}
