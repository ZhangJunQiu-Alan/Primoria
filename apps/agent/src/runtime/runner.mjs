import { AIMessage, HumanMessage, SystemMessage, ToolMessage } from "@langchain/core/messages";
import { EventType } from "@ag-ui/core";
import { createAguiEventMapper } from "./agui-events.mjs";

/** @param {unknown} content */
function contentToText(content) {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content.map((part) => typeof part === "string" ? part : String(part?.text ?? "")).join("\n");
}

/** A user message's content for the model: plain text, or multimodal blocks
 * when it carries AG-UI image parts (data or URL sources).
 * @param {unknown} content */
function userContent(content) {
  if (!Array.isArray(content) || !content.some((part) => part?.type === "image")) return contentToText(content);
  /** @type {any[]} */
  const blocks = [];
  for (const part of content) {
    if (typeof part === "string") blocks.push({ type: "text", text: part });
    else if (part?.type === "text") blocks.push({ type: "text", text: String(part.text ?? "") });
    else if (part?.type === "image" && part.source?.type === "data" && part.source.value) {
      blocks.push({ type: "image_url", image_url: { url: `data:${part.source.mimeType || "image/png"};base64,${part.source.value}` } });
    } else if (part?.type === "image" && part.source?.type === "url" && part.source.value) {
      blocks.push({ type: "image_url", image_url: { url: part.source.value } });
    }
  }
  return blocks;
}

/** @param {unknown} value */
function parseArgs(value) {
  if (value && typeof value === "object") return value;
  try {
    return JSON.parse(String(value ?? "{}"));
  } catch {
    return {};
  }
}

/** @param {any[]} [messages] */
export function toLangChainMessages(messages = []) {
  /** @type {any[]} */
  const converted = [];
  for (const message of messages) {
    const id = message.id;
    if (message.role === "user") converted.push(new HumanMessage({ id, content: userContent(message.content) }));
    if (message.role === "system" || message.role === "developer") {
      converted.push(new SystemMessage({ id, content: contentToText(message.content) }));
    }
    if (message.role === "assistant") {
      converted.push(new AIMessage({
        id,
        content: contentToText(message.content),
        tool_calls: (message.toolCalls ?? []).map((/** @type {any} */ call) => ({
          id: call.id,
          name: call.function.name,
          args: parseArgs(call.function.arguments),
          type: "tool_call",
        })),
      }));
    }
    if (message.role === "tool") {
      converted.push(new ToolMessage({
        id,
        content: contentToText(message.content),
        tool_call_id: message.toolCallId,
      }));
    }
  }
  return converted;
}

/** The tools' context. The owner is the run row's: the input's state is
 * client data the route merged with server fields, never the authority.
 * @param {any} input @param {string} ownerId */
function runtimeContext(input, ownerId) {
  return {
    primoria_owner_id: ownerId,
    user_id: ownerId,
    primoria_tutor_style: input?.state?.primoria_tutor_style,
    primoria_content_language: input?.state?.primoria_content_language,
    copilotkit: input?.state?.copilotkit,
  };
}

/** @param {any} error */
function retryableError(error) {
  const status = Number(error?.status ?? error?.response?.status ?? 0);
  if ([408, 409, 425, 429, 500, 502, 503, 504].includes(status)) return true;
  const code = String(error?.code ?? "").toLowerCase();
  const message = String(error?.message ?? error ?? "").toLowerCase();
  return ["timeout", "timed out", "econnreset", "econnrefused", "fetch failed", "rate limit", "temporarily unavailable"]
    .some((token) => code.includes(token) || message.includes(token));
}

/** Abort reasons with their own outcome; anything else is a failure. */
export const RUN_ABORT = Object.freeze({
  cancelled: "cancelled",
  shutdown: "shutdown",
  /** The executor's time slice ended: retry elsewhere if nothing was shown. */
  budget: "budget",
  /** The request that streams this run is about to end: no retry, since
   * nobody would see it. */
  deadline: "deadline",
  leaseLost: "lease_lost",
  heartbeatFailed: "heartbeat_failed",
});

/** @param {AbortSignal} signal */
function abortReasonText(signal) {
  const reason = signal.reason;
  if (typeof reason === "string") return reason;
  if (reason && typeof reason === "object" && "code" in reason && reason.code === "budget_exhausted") return RUN_ABORT.budget;
  if (reason instanceof Error && reason.name === "BudgetExhaustedError") return RUN_ABORT.budget;
  return String(reason ?? "aborted");
}

/**
 * Execute one claimed run to a terminal state (or leave it for stale-run
 * recovery on shutdown). Never throws.
 *
 * `signal` stops the run from outside: "shutdown" leaves the lease for
 * recovery, "cancelled" ends it cancelled, "budget" is a retryable failure
 * (requeued only if no output was produced yet), and any other reason
 * (e.g. "deadline") fails it.
 *
 * @param {{ store: any, graph: any, run: any, leaseMs?: number, signal?: AbortSignal }} options
 * @returns {Promise<"completed" | "cancelled" | "failed" | "queued" | "lost" | "shutdown">}
 */
export async function executeClaimedRun({ store, graph, run, leaseMs = 30_000, signal }) {
  const controller = new AbortController();
  const onExternalAbort = () => controller.abort(signal ? abortReasonText(signal) : "aborted");
  if (signal?.aborted) onExternalAbort();
  else signal?.addEventListener("abort", onExternalAbort, { once: true });
  const input = run.input;
  const leaseToken = run.lease_token;
  /** @param {Record<string, any>} event */
  const emit = (event) => store.appendEvent(run.id, leaseToken, event);
  const mapEvent = createAguiEventMapper(emit);
  /** @type {ReturnType<typeof setInterval> | undefined} */
  let heartbeat;
  try {
    const existing = await store.listEvents(run.id, 0);
    if (!existing.some((/** @type {any} */ row) => row.event?.type === EventType.RUN_STARTED)) {
      await emit({ type: EventType.RUN_STARTED, threadId: input.threadId, runId: input.runId });
    }

    heartbeat = setInterval(async () => {
      try {
        const result = await store.heartbeat(run.id, leaseToken, leaseMs);
        if (!result.active || result.cancelRequested) {
          controller.abort(result.cancelRequested ? RUN_ABORT.cancelled : RUN_ABORT.leaseLost);
        }
      } catch (error) {
        console.error("[agent-runtime] heartbeat failed", { runId: run.id, error });
        controller.abort(RUN_ABORT.heartbeatFailed);
      }
    }, Math.max(1_000, Math.floor(leaseMs / 3)));

    const forwardedConfig = input?.forwardedProps?.config ?? {};
    const config = {
      ...forwardedConfig,
      configurable: {
        ...(forwardedConfig.configurable ?? {}),
        thread_id: run.id,
        primoria_owner_id: run.owner_id,
        user_id: run.owner_id,
      },
      metadata: {
        ...(forwardedConfig.metadata ?? {}),
        primoria_run_id: run.id,
        primoria_owner_id: run.owner_id,
        user_id: run.owner_id,
      },
      context: runtimeContext(input, run.owner_id),
      signal: controller.signal,
      version: "v2",
    };
    const state = {
      ...(input.state ?? {}),
      primoria_owner_id: run.owner_id,
      user_id: run.owner_id,
      messages: toLangChainMessages(input.messages),
    };

    for await (const event of graph.streamEvents(state, config)) {
      if (controller.signal.aborted) throw new DOMException("Agent run aborted", "AbortError");
      await mapEvent(event);
    }
    if (controller.signal.aborted) throw new DOMException("Agent run aborted", "AbortError");

    const finished = await store.finish(run.id, leaseToken, {
      type: EventType.RUN_FINISHED,
      threadId: input.threadId,
      runId: input.runId,
    });
    return finished === "completed" || finished === "cancelled" ? finished : "lost";
  } catch (error) {
    const abortReason = controller.signal.aborted ? String(controller.signal.reason) : null;
    const code = /** @type {any} */ (error)?.code;
    try {
      if (code === "lease_lost") return "lost";
      if (abortReason === RUN_ABORT.cancelled || code === "run_cancelled") {
        return (await store.markCancelled(run.id, leaseToken)) ? "cancelled" : "lost";
      }
      if (abortReason === RUN_ABORT.shutdown) {
        // Leave the lease intact. Stale-run recovery applies the rule: retry
        // only if no user-visible/tool output was persisted.
        return "shutdown";
      }
      if (abortReason === RUN_ABORT.leaseLost) return "lost";
      const retryable = abortReason
        ? abortReason === RUN_ABORT.budget || abortReason === RUN_ABORT.heartbeatFailed
        : retryableError(error);
      const outcome = await store.fail(run.id, leaseToken, error, retryable);
      console.error("[agent-runtime] run failed", {
        runId: run.id,
        outcome,
        abortReason,
        error: error instanceof Error ? error.message : String(error),
      });
      return outcome;
    } catch (recordError) {
      console.error("[agent-runtime] could not record run outcome", { runId: run.id, recordError });
      return "lost";
    }
  } finally {
    if (heartbeat) clearInterval(heartbeat);
    signal?.removeEventListener("abort", onExternalAbort);
  }
}
