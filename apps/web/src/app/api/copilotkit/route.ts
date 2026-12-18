import {
  CopilotRuntime,
  ExperimentalEmptyAdapter,
  copilotRuntimeNextJSAppRouterEndpoint,
} from "@copilotkit/runtime";
import { LangGraphHttpAgent } from "@copilotkit/runtime/langgraph";
import { AgentRunner, type AgentRunnerRunRequest } from "@copilotkit/runtime/v2";
import {
  cancelTutorRun,
  cancelTutorRunsForClientThread,
  parseTutorRunInput,
  resolveTutorModel,
  resumeTutorRun,
  RUN_ABORT,
  startTutorRun,
  streamTutorRunEvents,
  type TutorRunOutcome,
} from "@primoria/agent/runtime/inline";
import { after, NextRequest } from "next/server";
import { EMPTY, Observable } from "rxjs";
import { normalizeCopilotMessagesWithAttachments } from "@/lib/agent-os";
import { MAX_EXPANDED_RUN_INPUT_CHARS } from "@/lib/ai/copilot-attachments";
import { parseRequestStart, REQUEST_START_HEADER } from "@/lib/runtime/request-budget";
import { getLearnerProfile } from "@/lib/learner-profile/store";
import { listActiveFacts } from "@/lib/learner-facts/store";
import { selectPlannerFacts } from "@/lib/courses/lesson-generation-context";
import { factsDirective, type LearnerFact, type LearnerProfile } from "@/lib/learner-profile/types";
import { buildCourseMaterialTutorContext, MATERIAL_CONTEXT_MARKER } from "@/lib/materials/tutor-context";

import { requireAuthUser } from "@/lib/auth/guard";
import { exceedsAgentInputArrayLimit } from "@primoria/contracts/agent-input-limits";
import { isSingleRouteEnvelope, runInputOf, withRunMessages } from "@/lib/copilot/run-envelope";
import { loadThreadSnapshot, threadSnapshotEvents } from "@/lib/copilot/thread-snapshot";
import { resolveTutorLanguage } from "@primoria/contracts/tutor-language";
import { getUserPreferences, type ContentLanguage } from "@/lib/settings/user-settings";

// The tutor run executes inside this invocation (Vercel Hobby cap).
export const maxDuration = 300;

// Deadlines measured from the start of the request, inside maxDuration: the
// run is stopped (and recorded as failed) first, then the stream ends with a
// RUN_ERROR if it is still open (and stops the run if it is still going).
const TUTOR_RUN_HARD_MS = 265_000;
const TUTOR_STREAM_DEADLINE_MS = 285_000;

/** Keep the function alive until `promise` settles, even after the client
 * disconnects. Outside a request scope (tests) the promise runs on anyway. */
function keepAlive(promise: Promise<unknown>) {
  try {
    after(promise);
  } catch {
    // no request scope
  }
}

/** Attachments are prepared for the model the tutor runs on (AI_MODEL_TUTOR):
 * images are only sent when that model can see them. */
function tutorModelSettings() {
  return { model: resolveTutorModel() };
}

function flattenCourseBlocks(course: any) {
  if (Array.isArray(course?.blocks)) return course.blocks;
  if (!Array.isArray(course?.lessons)) return [];
  return [...course.lessons]
    .sort((a, b) => Number(a?.sortKey ?? 0) - Number(b?.sortKey ?? 0))
    .flatMap((lesson) => (Array.isArray(lesson?.blocks) ? lesson.blocks : []));
}

function formatAvailableBlocks(course: any) {
  return flattenCourseBlocks(course)
    .map((block: any, index: number) => `${block.index ?? index + 1}. ${block.title ?? block.type} [${block.type}, id=${block.id}]`)
    .join("; ");
}

function formatCourseDetailContextForAgent(context: unknown) {
  const items = Array.isArray(context) ? context : [];
  const item = items.find((entry: any) => entry?.description === "Primoria course detail mode");
  if (!item?.value) return "";
  try {
    const parsed = JSON.parse(String(item.value));
    const course = parsed?.course;
    const selected = parsed?.selectedBlock;
    const selectedText = parsed?.selectedText;
    if (!course?.title) return "";
    return [
      "COURSE DETAIL MODE — highest priority for this run.",
      "The learner is inside an existing course detail page. Do not create a new course by default.",
      `Course id: ${course.id ?? ""}`,
      `Current course: ${course.title}`,
      `Topic: ${course.topic ?? ""}`,
      `Summary: ${course.summary ?? ""}`,
      `Selected block: ${selected ? `${selected.title ?? selected.type} (${selected.type}, id=${selected.id})` : "none; answer from the whole course"}`,
      `Selected text: ${selectedText?.text ? `"${String(selectedText.text)}" (block id=${selectedText.blockId}, ${selectedText.blockType ?? "block"})` : "none"}`,
      `Available blocks: ${formatAvailableBlocks(course)}`,
      "If selected text is present, treat phrases like this, selected part, make this simpler, rewrite this, or explain this as referring to that exact selected text and its owning block.",
      "For summarize/explain/practice questions, answer from this current course context. Only call request_course_intake if the learner explicitly asks for a new or different course.",
      "If asked to revise the selected text or selected block, call revise_selected_course_block.",
    ].join("\n");
  } catch {
    return "";
  }
}

// Tutor style is not part of this block: it travels as `primoria_tutor_style`
// run state and the Agent renders it into the system prompt.
function formatLearnerProfileContextForAgent(facts: LearnerFact[] = []) {
  // Same teaching-relevant facts the lesson Planner uses (preference /
  // prior_knowledge / learning_gap, ranked + capped); goal is profile-only.
  const selectedFacts = selectPlannerFacts(facts);
  if (selectedFacts.length === 0) return "";
  return [
    "PRIMORIA LEARNER PROFILE - hidden context.",
    factsDirective(selectedFacts),
    "This profile affects AI Tutor dialogue only. Do not use it to create or modify course lesson content.",
  ].join("\n");
}

function withHiddenAgentContext(content: unknown, contexts: string[]) {
  const visibleText = stripInjectedCourseContext(content);
  const text = [
    ...contexts.filter(Boolean),
    "",
    "Learner question:",
    visibleText,
  ].join("\n");
  // Images the learner attached stay with the message.
  const images = Array.isArray(content) ? content.filter((part) => part?.type === "image") : [];
  return images.length > 0 ? [{ type: "text", text }, ...images] : text;
}

function stripInjectedCourseContext(content: unknown) {
  const text = contentToText(content);
  const marker = "Learner question:";
  const hasHiddenContext = text.includes("COURSE DETAIL MODE") || text.includes("PRIMORIA LEARNER PROFILE") || text.includes(MATERIAL_CONTEXT_MARKER);
  if (!hasHiddenContext || !text.includes(marker)) return text;
  const index = text.lastIndexOf(marker);
  return text.slice(index + marker.length).trimStart();
}

function contentToText(content: unknown) {
  if (typeof content === "string") return content;
  if (Array.isArray(content)) {
    return content
      .map((part) => {
        if (typeof part === "string") return part;
        if (part && typeof part === "object" && "text" in part) return String((part as { text?: unknown }).text ?? "");
        return "";
      })
      .join("\n");
  }
  return String(content ?? "");
}

function normalizeAgentMessages(messages: any[] = [], context?: unknown, learnerFacts: LearnerFact[] = [], materialContext = "") {
  const normalized = messages
    .filter((message) => message?.role !== "reasoning" && message?.role !== "activity")
    .map((message) => {
      if (message?.role === "developer") {
        return { ...message, role: "system" };
      }
      return message;
    });
  const courseContext = formatCourseDetailContextForAgent(context);
  const profileContext = formatLearnerProfileContextForAgent(learnerFacts);
  // Material excerpts only accompany course detail mode (they are retrieved
  // for a material course the learner has open).
  const excerptContext = courseContext ? materialContext : "";
  if (!courseContext && !profileContext) return normalized;
  const lastUserIndex = normalized.findLastIndex((message) => message?.role === "user");
  if (lastUserIndex < 0) return normalized;
  const contexts = [profileContext, courseContext, excerptContext].filter(Boolean);
  return normalized.map((message, index) =>
    index === lastUserIndex
      ? { ...message, content: withHiddenAgentContext(message.content, contexts) }
      : message,
  );
}

function sanitizeAgentState(state: any) {
  if (!state || !Array.isArray(state.messages)) return state ?? {};
  return {
    ...state,
    messages: state.messages.map((message: any) => ({
      ...message,
      content: stripInjectedCourseContext(message?.content),
    })),
  };
}

// Runs the tutor graph in-process. The class extends LangGraphHttpAgent only
// for CopilotKit's agent plumbing (clone, message/state handling); run() never
// makes an HTTP request. Events come from the durable event log.
class PrimoriaTutorAgent extends LangGraphHttpAgent {
  ownerId: string;
  learnerProfile: LearnerProfile | null;
  learnerFacts: LearnerFact[];
  materialContext: string;
  contentLanguage: ContentLanguage;
  requestStartedAt: number;
  requestSignal: AbortSignal | null;
  detached: AbortController;

  constructor(config: ConstructorParameters<typeof LangGraphHttpAgent>[0] & { ownerId: string; learnerProfile?: LearnerProfile | null; learnerFacts?: LearnerFact[]; materialContext?: string; contentLanguage?: ContentLanguage; requestStartedAt: number; requestSignal?: AbortSignal | null }) {
    const { ownerId, learnerProfile, learnerFacts, materialContext, contentLanguage, requestStartedAt, requestSignal, ...agentConfig } = config;
    super(agentConfig);
    this.ownerId = ownerId;
    this.learnerProfile = learnerProfile ?? null;
    this.learnerFacts = learnerFacts ?? [];
    this.materialContext = materialContext ?? "";
    this.contentLanguage = contentLanguage ?? "auto";
    this.requestStartedAt = requestStartedAt;
    this.requestSignal = requestSignal ?? null;
    this.detached = new AbortController();
  }

  clone() {
    const cloned = super.clone() as PrimoriaTutorAgent;
    cloned.ownerId = this.ownerId;
    cloned.learnerProfile = this.learnerProfile;
    cloned.learnerFacts = this.learnerFacts;
    cloned.materialContext = this.materialContext;
    cloned.contentLanguage = this.contentLanguage;
    cloned.requestStartedAt = this.requestStartedAt;
    cloned.requestSignal = this.requestSignal;
    cloned.detached = new AbortController();
    return cloned;
  }

  /** Stop streaming to this request; the run itself is not touched. */
  detach() {
    this.detached.abort();
  }

  connect() {
    // Product chat history is restored from Postgres on the web side.
    return EMPTY as any;
  }

  // Keep Primoria product chat history in Postgres while using a fresh
  // LangGraph runtime checkpoint per run. This avoids stale dev checkpoints
  // causing @ag-ui/langgraph "Message not found" errors.
  private prepareRunInput(input: any) {
    const ownerId = this.ownerId;
    const appContext = Array.isArray(input?.context) ? input.context : [];
    const sanitizedState = sanitizeAgentState(input?.state);
    return {
      ...input,
      threadId: input.runId,
      messages: normalizeAgentMessages(input?.messages, appContext, this.learnerFacts, this.materialContext),
      state: {
        ...sanitizedState,
        primoria_owner_id: ownerId,
        user_id: ownerId,
        // Lets a stop request from any instance find this run.
        primoria_client_thread_id: typeof input?.threadId === "string" ? input.threadId : null,
        // Always set server-side so a client-supplied value never survives the spread.
        primoria_tutor_style: this.learnerProfile?.tutorStyle ?? null,
        primoria_content_language: resolveTutorLanguage(this.contentLanguage, input?.messages),
        copilotkit: {
          ...(input?.state?.copilotkit ?? {}),
          context: appContext,
        },
      },
      // Keep CopilotKit/AG-UI readable context as the array shape expected by
      // the LangGraph adapter. Owner data is passed via state/config below.
      context: appContext,
      forwardedProps: {
        ...(input?.forwardedProps ?? {}),
        config: {
          ...(input?.forwardedProps?.config ?? {}),
          configurable: {
            ...(input?.forwardedProps?.config?.configurable ?? {}),
            primoria_owner_id: ownerId,
          },
          metadata: {
            ...(input?.forwardedProps?.config?.metadata ?? {}),
            primoria_owner_id: ownerId,
          },
        },
      },
    };
  }

  run(input: any): any {
    // The run input is persisted as JSON; drop anything that is not.
    const prepared = JSON.parse(JSON.stringify(this.prepareRunInput(input)));
    return new Observable<any>((subscriber) => {
      const unsubscribed = new AbortController();
      const stopStreaming = AbortSignal.any([unsubscribed.signal, this.detached.signal]);
      this.streamRun(prepared, (event) => subscriber.next(event), stopStreaming)
        .then(() => subscriber.complete(), (error) => subscriber.error(error));
      return () => unsubscribed.abort();
    });
  }

  private async streamRun(prepared: unknown, emit: (event: unknown) => void, stopStreaming: AbortSignal) {
    const ownerId = this.ownerId;
    const runInput = parseTutorRunInput(prepared);
    // The run stops (and is recorded as failed) before the function's limit;
    // the stream then ends with its RUN_ERROR.
    const runDeadline = new AbortController();
    const timer = setTimeout(
      () => runDeadline.abort(RUN_ABORT.deadline),
      Math.max(0, this.requestStartedAt + TUTOR_RUN_HARD_MS - Date.now()),
    );
    timer.unref?.();
    let runId: string;
    let ownsRun: boolean;
    try {
      const started = await startTutorRun(runInput, ownerId, { signal: runDeadline.signal, requestedAt: this.requestStartedAt });
      runId = started.runId;
      // Only the request that created the run executes it and may stop it by
      // leaving or by its deadline. A repeated request for the run only
      // watches it: the learner's own request may still be showing it.
      ownsRun = started.created;
      if (started.execution) {
        keepAlive(executeWithRetries(started.execution, runId, ownerId, runDeadline.signal).finally(() => clearTimeout(timer)));
      } else {
        clearTimeout(timer);
      }
    } catch (error) {
      clearTimeout(timer);
      throw error;
    }

    // The learner left (tab closed, request aborted): nobody can see this run
    // (there is no resume), so stop it rather than pay for it.
    const requestSignal = this.requestSignal;
    const cancelForGoneClient = () => {
      keepAlive(cancelTutorRun(runId, ownerId).catch((error) => {
        console.error("[copilotkit] tutor run cancel failed", error instanceof Error ? error.message : error);
      }));
    };
    if (ownsRun) {
      if (requestSignal?.aborted) cancelForGoneClient();
      else requestSignal?.addEventListener("abort", cancelForGoneClient, { once: true });
    }
    try {
      for await (const event of streamTutorRunEvents(runId, ownerId, {
        signal: stopStreaming,
        deadlineAt: this.requestStartedAt + TUTOR_STREAM_DEADLINE_MS,
        // A request that only watches ends its own stream at its deadline.
        cancelOnDeadline: ownsRun,
      })) {
        emit(event);
      }
    } finally {
      requestSignal?.removeEventListener("abort", cancelForGoneClient);
    }
  }
}

/** Run the tutor run to its end in this request, running it again here when
 * a transient error requeued it (instead of waiting for the job executor). */
async function executeWithRetries(execution: Promise<TutorRunOutcome>, runId: string, ownerId: string, signal: AbortSignal) {
  try {
    let outcome = await execution;
    while (outcome === "queued" && !signal.aborted) {
      const next = await resumeTutorRun(runId, ownerId, { signal });
      if (!next) return;
      outcome = await next;
    }
  } catch (error) {
    // The run's lease expires and the job executor recovers it.
    console.error("[copilotkit] tutor run retry failed", error instanceof Error ? error.message : error);
  }
}

const RUN_START_ERRORS: Record<string, string> = {
  agent_input_too_large: "This conversation is too long to continue. Start a new chat.",
  run_id_conflict: "This message was already sent. Send it again to retry.",
  owner_mismatch: "This message was already sent. Send it again to retry.",
};

function publicRunError(error: unknown) {
  const code = (error as { code?: unknown } | null)?.code;
  const known = typeof code === "string" ? RUN_START_ERRORS[code] : undefined;
  if (!known) console.error("[copilotkit] tutor run failed", error instanceof Error ? error.message : error);
  return { message: known ?? "The tutor could not answer. Please retry.", code: typeof code === "string" && known ? code : "tutor_unavailable" };
}

// CopilotKit's default runner keeps every thread's events in process memory,
// keyed by the client's thread id and shared by all learners on a warm
// instance; a second run of a thread there fails with "Thread already
// running". Runs live in Postgres here, so this runner holds no state: run
// streams this request's agent, connect has nothing to replay (the page
// restores history from Postgres), and stop is handled by the route against
// the run store.
class RequestScopedRunner extends AgentRunner {
  constructor(private readonly ownerId: string) {
    super();
  }

  run({ agent, input }: AgentRunnerRunRequest): any {
    return new Observable<any>((subscriber) => {
      let ended = false;
      agent
        .runAgent(input, {
          onEvent: ({ event }) => {
            if (event.type === "RUN_FINISHED" || event.type === "RUN_ERROR") ended = true;
            subscriber.next(event);
          },
        })
        .then(
          () => subscriber.complete(),
          (error) => {
            if (!ended) subscriber.next({ type: "RUN_ERROR", ...publicRunError(error) });
            subscriber.complete();
          },
        );
      return () => (agent as unknown as PrimoriaTutorAgent).detach?.();
    });
  }

  // The chat clears its messages before it connects: reconnecting replays the
  // learner's saved conversation for the thread, which any instance can load.
  connect({ threadId }: { threadId: string }): any {
    return new Observable<any>((subscriber) => {
      let closed = false;
      loadThreadSnapshot(this.ownerId, threadId).then(
        (messages) => {
          if (closed) return;
          for (const event of threadSnapshotEvents(threadId, messages)) subscriber.next(event);
          subscriber.complete();
        },
        (error) => {
          console.warn("[copilotkit] could not load the saved conversation", error instanceof Error ? error.message : error);
          if (!closed) subscriber.complete();
        },
      );
      return () => {
        closed = true;
      };
    });
  }

  async isRunning() {
    return false;
  }

  async stop() {
    return false;
  }
}

export const POST = async (req: NextRequest) => {
  // When the request reached the platform (the proxy stamps it): it orders a
  // stop against the runs of the same chat, whichever instance starts first,
  // and the run's deadlines count from it.
  const requestStartedAt = parseRequestStart(req.headers.get(REQUEST_START_HEADER)) ?? Date.now();
  const { denied, user } = await requireAuthUser();
  if (denied) return denied;
  const ownerId = user?.id ?? "local-dev";
  const json = await readJsonBody(req);
  const method = isSingleRouteEnvelope(json?.body) ? json.body.method : null;

  // A stop is recorded in the run store: whichever instance executes the run
  // sees it, and a run whose request is still being prepared is cancelled as
  // soon as it is created.
  if (method === "agent/stop") {
    const threadId = json?.body?.params?.threadId;
    if (typeof threadId !== "string" || !threadId) {
      return Response.json({ error: "threadId is required" }, { status: 400 });
    }
    try {
      await cancelTutorRunsForClientThread(ownerId, threadId, requestStartedAt);
    } catch (error) {
      console.error("[copilotkit] tutor stop failed", error instanceof Error ? error.message : error);
      return Response.json({ error: "Failed to stop agent" }, { status: 503 });
    }
    return Response.json({
      stopped: true,
      interrupt: { type: "RUN_ERROR", message: "Run stopped by user", code: "STOPPED" },
    });
  }

  // The browser's single-endpoint transport wraps the run input in an envelope.
  // CopilotKit parses the AG-UI input of both run and connect, so both are
  // bounded before it does.
  const envelopeInput = method === "agent/run" || method === "agent/connect" ? runInputOf(json?.body) : null;
  if (exceedsAgentInputArrayLimit(envelopeInput)) return Response.json({ error: "agent_input_too_large" }, { status: 413 });
  const runInput = method === "agent/run" ? envelopeInput : null;

  // Learner context, material retrieval and attachments only matter to a run.
  const [learnerProfile, learnerFacts, materialContext, preferences] = user?.id && runInput
    ? await Promise.all([getLearnerProfile(user.id), listActiveFacts(user.id), materialContextFor(user.id, runInput), getUserPreferences(user.id)])
    : [null, [] as LearnerFact[], "", { contentLanguage: "auto" as const }];

  let normalizedRequest: NextRequest = req;
  if (json && runInput && Array.isArray(runInput.messages)) {
    try {
      normalizedRequest = await requestWithNormalizedAttachments(req, json.body, runInput.messages, ownerId);
    } catch (error) {
      if (error instanceof ExpandedInputTooLargeError) {
        return Response.json(
          { error: "This conversation is too large to send. Start a new chat, or send fewer or smaller files.", code: "agent_input_too_large" },
          { status: 413 },
        );
      }
      // Attachment limits and unsupported types: the learner can fix these.
      const message = error instanceof Error ? error.message : "The attachments could not be read.";
      return Response.json({ error: message, code: "invalid_attachment" }, { status: 400 });
    }
  }
  const primoriaAgent = new PrimoriaTutorAgent({
    url: "inline://primoria-tutor",
    agentId: "primoria_tutor",
    ownerId,
    learnerProfile,
    learnerFacts,
    materialContext,
    contentLanguage: preferences.contentLanguage,
    requestStartedAt,
    requestSignal: req.signal,
  });

  const { handleRequest } = copilotRuntimeNextJSAppRouterEndpoint({
    endpoint: "/api/copilotkit",
    serviceAdapter: new ExperimentalEmptyAdapter(),
    runtime: new CopilotRuntime({
      agents: {
        primoria_tutor: primoriaAgent as any,
      },
      runner: new RequestScopedRunner(ownerId),
    }),
  });
  const response = await handleRequest(normalizedRequest);
  if (response.headers.get("content-type")?.includes("text/event-stream")) {
    const headers = new Headers(response.headers);
    headers.set("content-type", "text/event-stream; charset=utf-8");
    return new Response(response.body, { status: response.status, statusText: response.statusText, headers });
  }
  return response;
};

// Retrieval for the learner's latest question when the course rail is open on
// a material course. Grounding is an enhancement: any failure answers from the
// ordinary course context instead of failing the run.
async function materialContextFor(ownerId: string, body: any): Promise<string> {
  const messages = Array.isArray(body?.messages) ? body.messages : [];
  const latestUser = [...messages].reverse().find((message: any) => message?.role === "user");
  if (!latestUser || !Array.isArray(body?.context)) return "";
  try {
    return await buildCourseMaterialTutorContext({
      ownerId,
      context: body.context,
      question: stripInjectedCourseContext(latestUser.content),
    });
  } catch (error) {
    console.warn("[copilotkit] material retrieval failed:", error instanceof Error ? error.message : error);
    return "";
  }
}

async function readJsonBody(req: NextRequest): Promise<{ body: any } | null> {
  try {
    return { body: await req.clone().json() };
  } catch {
    // Request has no JSON body or is empty
    return null;
  }
}

class ExpandedInputTooLargeError extends Error {}

async function requestWithNormalizedAttachments(req: NextRequest, body: unknown, runMessages: unknown[], ownerId: string) {
  const messages = await normalizeCopilotMessagesWithAttachments(runMessages as never, tutorModelSettings(), { ownerId });
  const expanded = JSON.stringify(withRunMessages(body, messages));
  if (expanded.length > MAX_EXPANDED_RUN_INPUT_CHARS) throw new ExpandedInputTooLargeError();
  const headers = new Headers(req.headers);
  headers.set("content-type", "application/json");
  headers.delete("content-length");

  return new NextRequest(req.url, {
    method: req.method,
    headers,
    body: expanded,
    // CopilotKit stops streaming when the learner disconnects.
    signal: req.signal,
  });
}
