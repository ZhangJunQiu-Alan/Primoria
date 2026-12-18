// @vitest-environment node
import { beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";

// The chat route with the tutor runtime mocked: what CopilotKit does with the
// runner (per-request state only), and what the route does on stop.

const inline = vi.hoisted(() => ({
  startTutorRun: vi.fn(),
  streamTutorRunEvents: vi.fn(),
  cancelTutorRun: vi.fn(async () => true),
  cancelTutorRunsForClientThread: vi.fn(async () => 1),
  resumeTutorRun: vi.fn(async () => null),
  parseTutorRunInput: vi.fn((input: unknown) => input),
  resolveTutorModel: vi.fn(() => "deepseek-flash"),
  RUN_ABORT: { deadline: "deadline" },
}));
const auth = vi.hoisted(() => ({ userId: "owner-a" }));
const history = vi.hoisted(() => ({ listCopilotMessages: vi.fn(async (_ownerId: string, _threadId: string): Promise<unknown[]> => []) }));

vi.mock("@primoria/agent/runtime/inline", async (importOriginal) => ({
  ...inline,
  snapshotMessages: (await importOriginal<typeof import("@primoria/agent/runtime/inline")>()).snapshotMessages,
}));
vi.mock("@/lib/auth/guard", () => ({ requireAuthUser: async () => ({ denied: null, user: { id: auth.userId } }) }));
vi.mock("@/lib/learner-profile/store", () => ({ getLearnerProfile: async () => null }));
vi.mock("@/lib/learner-facts/store", () => ({ listActiveFacts: async () => [] }));
vi.mock("@/lib/settings/user-settings", () => ({ getUserPreferences: async () => ({ contentLanguage: "auto" }) }));
vi.mock("@/lib/courses/lesson-generation-context", () => ({ selectPlannerFacts: () => [] }));
vi.mock("@/lib/materials/tutor-context", () => ({ buildCourseMaterialTutorContext: async () => "", MATERIAL_CONTEXT_MARKER: "MATERIAL EXCERPTS" }));
vi.mock("@/lib/copilot/thread-repository", () => history);
const agentOs = vi.hoisted(() => ({ normalizeCopilotMessagesWithAttachments: vi.fn(async (messages: unknown[]) => messages) }));
vi.mock("@/lib/agent-os", () => agentOs);

const { POST } = await import("@/app/api/copilotkit/route");

function envelope(method: string, body?: unknown, params: Record<string, unknown> = { agentId: "primoria_tutor" }, signal?: AbortSignal, arrivedAt?: number) {
  return new NextRequest("http://localhost/api/copilotkit", {
    method: "POST",
    headers: { "content-type": "application/json", ...(arrivedAt ? { "x-primoria-request-start": String(arrivedAt) } : {}) },
    body: JSON.stringify({ method, params, ...(body ? { body } : {}) }),
    signal,
  });
}

// CopilotKit's SSE writer enqueues strings (Next.js writes them to the socket
// as is); Response.text() would insist on bytes.
async function readBody(response: Response) {
  if (!response.body) return "";
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let text = "";
  for (;;) {
    const { done, value } = await reader.read();
    if (done) return text;
    text += typeof value === "string" ? value : decoder.decode(value, { stream: true });
  }
}

function runInput(threadId: string, text: string) {
  return {
    threadId,
    runId: `run-${Math.random().toString(36).slice(2)}`,
    messages: [{ id: `m-${Math.random()}`, role: "user", content: text }],
    tools: [],
    context: [],
    state: {},
    forwardedProps: {},
  };
}

function scriptedEvents(runId: string, threadId: string, reply: string) {
  return async function* () {
    yield { type: "RUN_STARTED", threadId, runId };
    yield { type: "TEXT_MESSAGE_START", messageId: `a-${runId}`, role: "assistant" };
    yield { type: "TEXT_MESSAGE_CONTENT", messageId: `a-${runId}`, delta: reply };
    yield { type: "TEXT_MESSAGE_END", messageId: `a-${runId}` };
    yield { type: "RUN_FINISHED", threadId, runId };
  };
}

beforeEach(() => {
  vi.clearAllMocks();
  auth.userId = "owner-a";
  inline.startTutorRun.mockImplementation(async (input: { runId: string }) => ({ runId: input.runId, created: true, execution: null }));
  inline.streamTutorRunEvents.mockImplementation((runId: string) => scriptedEvents(runId, "t", `reply to ${runId}`)());
});

describe("tutor chat route", () => {
  it("runs the same chat thread again on a warm instance, even while an earlier stream is open", async () => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    inline.streamTutorRunEvents.mockImplementationOnce((runId: string) => (async function* () {
      yield* scriptedEvents(runId, "t", "slow first")();
      await gate;
    })());
    const first = POST(envelope("agent/run", runInput("thread-1", "first")));
    const firstBody = (async () => readBody(await first))();
    await new Promise((resolve) => setTimeout(resolve, 20));
    const second = await readBody(await POST(envelope("agent/run", runInput("thread-1", "second"))));
    expect(second).toContain("RUN_FINISHED");
    expect(second).not.toContain("already running");
    release();
    expect(await firstBody).toContain("slow first");
    expect(inline.startTutorRun).toHaveBeenCalledTimes(2);
  });

  it("starts runs as the signed-in learner and passes the request time for stop races", async () => {
    await readBody(await POST(envelope("agent/run", runInput("thread-2", "hi"))));
    const [input, ownerId, options] = inline.startTutorRun.mock.calls[0] as [any, string, any];
    expect(ownerId).toBe("owner-a");
    expect(input.state.primoria_client_thread_id).toBe("thread-2");
    expect(input.state.primoria_owner_id).toBe("owner-a");
    expect(typeof options.requestedAt).toBe("number");
  });

  it("orders a stop and a run by when they reached the platform, not when their handlers started", async () => {
    const now = Date.now();
    // The stop arrived first but its instance started later than the run's.
    await readBody(await POST(envelope("agent/run", runInput("thread-order", "next question"), undefined, undefined, now - 1_000)));
    await POST(envelope("agent/stop", undefined, { agentId: "primoria_tutor", threadId: "thread-order" }, undefined, now - 2_000));
    const [, , runOptions] = inline.startTutorRun.mock.calls[0] as [unknown, string, { requestedAt: number }];
    expect(runOptions.requestedAt).toBe(now - 1_000);
    expect(inline.cancelTutorRunsForClientThread).toHaveBeenCalledWith("owner-a", "thread-order", now - 2_000);
  });

  it("keeps an attached image when hidden course context is added to the question", async () => {
    const input = runInput("thread-7", "");
    input.messages = [{
      id: "m-image",
      role: "user",
      content: [
        { type: "text", text: "What does this graph show?" },
        { type: "image", source: { type: "data", mimeType: "image/png", value: "iVBORw0KGgo=" } },
      ],
    }] as never;
    input.context = [{ description: "Primoria course detail mode", value: JSON.stringify({ course: { id: "c1", title: "Thermodynamics", lessons: [] } }) }] as never;
    await readBody(await POST(envelope("agent/run", input)));
    const [started] = inline.startTutorRun.mock.calls[0] as [any];
    const content = started.messages.at(-1).content;
    expect(Array.isArray(content)).toBe(true);
    expect(content[0].text).toContain("COURSE DETAIL MODE");
    expect(content[0].text).toContain("What does this graph show?");
    expect(content[1]).toEqual({ type: "image", source: { type: "data", mimeType: "image/png", value: "iVBORw0KGgo=" } });
  });

  it("replays nothing from another learner's run on connect", async () => {
    await readBody(await POST(envelope("agent/run", runInput("thread-3", "secret question"))));
    auth.userId = "owner-b";
    const response = await POST(envelope("agent/connect", runInput("thread-3", ""), { agentId: "primoria_tutor" }));
    const body = await readBody(response);
    expect(history.listCopilotMessages).toHaveBeenCalledWith("owner-b", "thread-3");
    expect(body).not.toContain("secret question");
    expect(body).not.toContain("reply to");
    expect(body).not.toContain("MESSAGES_SNAPSHOT");
  });

  it("restores the learner's saved conversation on connect, whichever instance serves it", async () => {
    const call = { id: "call-1", type: "function", function: { name: "request_course_intake", arguments: JSON.stringify({ query: "Python" }) } };
    history.listCopilotMessages.mockResolvedValueOnce([
      { id: "u1", role: "user", content: "I want to learn Python", metadata: { source: "copilotkit" } },
      { id: "a1", role: "assistant", content: "", metadata: { source: "copilotkit", interactiveToolCalls: [call] } },
      { id: "t1", role: "tool", content: JSON.stringify({ type: "course_intake", query: "Python" }), metadata: { source: "copilotkit", interactiveToolCallId: "call-1" } },
    ]);
    const body = await readBody(await POST(envelope("agent/connect", runInput("thread-4", ""))));
    expect(history.listCopilotMessages).toHaveBeenCalledWith("owner-a", "thread-4");
    const snapshot = body.split("\n").filter((line) => line.startsWith("data: ")).map((line) => JSON.parse(line.slice(6))).find((event) => event.type === "MESSAGES_SNAPSHOT");
    expect(snapshot.messages.map((message: { id: string; role: string }) => `${message.role}:${message.id}`)).toEqual(["user:u1", "assistant:a1", "tool:t1"]);
    expect(snapshot.messages[1].toolCalls[0].function.name).toBe("request_course_intake");
    expect(snapshot.messages[2].toolCallId).toBe("call-1");
  });

  it("drops a malformed saved message instead of the whole conversation", async () => {
    const call = { id: "call-2", type: "function", function: { name: "request_course_intake", arguments: "{}" } };
    history.listCopilotMessages.mockResolvedValueOnce([
      { id: "u1", role: "user", content: "hello", metadata: { source: "copilotkit" } },
      { id: "a1", role: "assistant", content: "", metadata: { source: "copilotkit", interactiveToolCalls: [call] } },
      { id: "t1", role: "tool", content: "{}", metadata: { source: "copilotkit", interactiveToolCallId: 17 } },
      { id: "t2", role: "tool", content: "{}", metadata: { source: "copilotkit", interactiveToolCallId: "call-missing" } },
      { id: "u2", role: "user", content: "still here", metadata: { source: "copilotkit" } },
    ]);
    const body = await readBody(await POST(envelope("agent/connect", runInput("thread-6", ""))));
    const snapshot = body.split("\n").filter((line) => line.startsWith("data: ")).map((line) => JSON.parse(line.slice(6))).find((event) => event.type === "MESSAGES_SNAPSHOT");
    const kept = snapshot.messages.map((message: { id: string }) => message.id);
    expect(kept).toContain("u1");
    expect(kept).toContain("u2");
    expect(kept).not.toContain("t1");
    expect(kept).not.toContain("t2");
  });

  it("a request that only watches an existing run does not stop it when it leaves", async () => {
    for (const [created, executes] of [[false, false], [true, false], [true, true]] as const) {
      vi.clearAllMocks();
      inline.startTutorRun.mockImplementationOnce(async (input: { runId: string }) => ({
        runId: input.runId,
        created,
        execution: executes ? Promise.resolve("completed" as const) : null,
      }));
      let release!: () => void;
      const gate = new Promise<void>((resolve) => { release = resolve; });
      inline.streamTutorRunEvents.mockImplementationOnce((runId: string) => (async function* () {
        yield { type: "RUN_STARTED", threadId: "t", runId };
        await gate;
      })());
      const leave = new AbortController();
      const response = await POST(envelope("agent/run", runInput("thread-watch", "hi"), undefined, leave.signal));
      const reader = response.body!.getReader();
      void reader.read().catch(() => undefined);
      await vi.waitFor(() => expect(inline.streamTutorRunEvents).toHaveBeenCalled());
      leave.abort();
      await new Promise((resolve) => setTimeout(resolve, 20));
      expect(inline.cancelTutorRun).toHaveBeenCalledTimes(created ? 1 : 0);
      expect(inline.streamTutorRunEvents).toHaveBeenCalledWith(expect.any(String), "owner-a", expect.objectContaining({ cancelOnDeadline: created }));
      release();
      // The client is gone; its body is never read to the end.
      void reader.cancel().catch(() => undefined);
    }
  });

  it("bounds the AG-UI input of a reconnect before CopilotKit parses it", async () => {
    const input = runInput("thread-big-connect", "");
    input.messages = Array.from({ length: 10_001 }, (_, n) => ({ id: `m${n}`, role: "user", content: "x" }));
    const response = await POST(envelope("agent/connect", input));
    expect(response.status).toBe(413);
    expect(history.listCopilotMessages).not.toHaveBeenCalled();
  });

  it("still connects when the saved conversation cannot be loaded", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    history.listCopilotMessages.mockRejectedValueOnce(new Error("db down"));
    const response = await POST(envelope("agent/connect", runInput("thread-5", "")));
    expect(response.status).toBe(200);
    expect(await readBody(response)).not.toContain("MESSAGES_SNAPSHOT");
    warn.mockRestore();
  });

  it("records a stop for the signed-in learner's thread only", async () => {
    auth.userId = "owner-b";
    const response = await POST(envelope("agent/stop", undefined, { agentId: "primoria_tutor", threadId: "thread-4" }));
    expect(await response.json()).toMatchObject({ stopped: true });
    expect(inline.cancelTutorRunsForClientThread).toHaveBeenCalledWith("owner-b", "thread-4", expect.any(Number));
  });

  it("does not load learner context or attachments for a stop", async () => {
    await POST(envelope("agent/stop", undefined, { agentId: "primoria_tutor", threadId: "thread-5" }));
    expect(inline.startTutorRun).not.toHaveBeenCalled();
  });

  it("refuses a run whose expanded attachments exceed the input ceiling, before starting it", async () => {
    agentOs.normalizeCopilotMessagesWithAttachments.mockImplementationOnce(async () => [
      { id: "m-big", role: "user", content: "y".repeat(31 * 1024 * 1024) },
    ]);
    const response = await POST(envelope("agent/run", runInput("thread-big", "look at these")));
    expect(response.status).toBe(413);
    expect((await response.json()).code).toBe("agent_input_too_large");
    expect(inline.startTutorRun).not.toHaveBeenCalled();
  });

  it("ends the stream with a readable error when the run cannot start", async () => {
    inline.startTutorRun.mockRejectedValueOnce(Object.assign(new Error("database is down: password=hunter2"), { code: "ECONNREFUSED" }));
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    const body = await readBody(await POST(envelope("agent/run", runInput("thread-6", "hi"))));
    expect(body).toContain("RUN_ERROR");
    expect(body).toContain("The tutor could not answer");
    expect(body).not.toContain("hunter2");
  });
});
