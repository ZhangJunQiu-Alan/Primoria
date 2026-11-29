import { randomUUID } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import { AIMessage, HumanMessage, SystemMessage, ToolMessage } from "@langchain/core/messages";
import { EventType } from "@ag-ui/core";
import { createIdleBackoff, getIdlePollIntervals } from "@primoria/contracts/idle-backoff";
import { createAguiEventMapper } from "./agui-events.mjs";

/** @param {unknown} content */
function contentToText(content) {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content.map((part) => typeof part === "string" ? part : String(part?.text ?? "")).join("\n");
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
    if (message.role === "user") converted.push(new HumanMessage({ id, content: contentToText(message.content) }));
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

/** @param {any} input */
function runtimeContext(input) {
  return {
    primoria_owner_id: input?.state?.primoria_owner_id,
    user_id: input?.state?.user_id,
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

/** @param {{ store: any, graph: any, concurrency?: number, leaseMs?: number, pollMs?: number, pollMaxMs?: number }} options */
export function createRunWorker({ store, graph, concurrency = 2, leaseMs = 30_000, pollMs, pollMaxMs }) {
  const workerId = `agent_${process.pid}_${randomUUID()}`;
  const pollIntervals = getIdlePollIntervals(pollMs ?? process.env.AGENT_RUN_POLL_MS, pollMaxMs ?? process.env.AGENT_RUN_POLL_MAX_MS, 250);
  const controllers = new Map();
  /** @type {Promise<void>[]} */
  const loops = [];
  let stopping = false;
  let idleWake = new AbortController();

  /** @param {any} run */
  async function execute(run) {
    const controller = new AbortController();
    controllers.set(run.id, controller);
    const input = run.input;
    const leaseToken = run.lease_token;
    /** @param {Record<string, any>} event */
    const emit = (event) => store.appendEvent(run.id, leaseToken, event);
    const mapEvent = createAguiEventMapper(emit);
    let heartbeat;
    try {
      const existing = await store.listEvents(run.id, 0);
      if (!existing.some((/** @type {any} */ row) => row.event?.type === EventType.RUN_STARTED)) {
        await emit({ type: EventType.RUN_STARTED, threadId: input.threadId, runId: input.runId });
      }

      heartbeat = setInterval(async () => {
        try {
          const result = await store.heartbeat(run.id, leaseToken, leaseMs);
          if (!result.active || result.cancelRequested) controller.abort(result.cancelRequested ? "cancelled" : "lease_lost");
        } catch (error) {
          console.error("[agent-runtime] heartbeat failed", { runId: run.id, error });
          controller.abort("heartbeat_failed");
        }
      }, Math.max(1_000, Math.floor(leaseMs / 3)));

      const forwardedConfig = input?.forwardedProps?.config ?? {};
      const config = {
        ...forwardedConfig,
        configurable: {
          ...(forwardedConfig.configurable ?? {}),
          thread_id: run.id,
        },
        metadata: {
          ...(forwardedConfig.metadata ?? {}),
          primoria_run_id: run.id,
        },
        context: runtimeContext(input),
        signal: controller.signal,
        version: "v2",
      };
      const state = {
        ...(input.state ?? {}),
        messages: toLangChainMessages(input.messages),
      };

      for await (const event of graph.streamEvents(state, config)) {
        if (controller.signal.aborted) throw new DOMException("Agent run aborted", "AbortError");
        await mapEvent(event);
      }

      await store.finish(run.id, leaseToken, {
        type: EventType.RUN_FINISHED,
        threadId: input.threadId,
        runId: input.runId,
      });
    } catch (error) {
      const abortReason = controller.signal.aborted ? String(controller.signal.reason) : null;
      if (abortReason === "cancelled") {
        await store.markCancelled(run.id, leaseToken);
      } else if (abortReason === "shutdown") {
        // Leave the lease intact. The next process applies the stale-run rule:
        // retry only if no user-visible/tool output was persisted.
      } else {
        const outcome = await store.fail(run.id, leaseToken, error, retryableError(error));
        console.error("[agent-runtime] run failed", {
          runId: run.id,
          outcome,
          error: error instanceof Error ? error.message : String(error),
        });
      }
    } finally {
      if (heartbeat) clearInterval(heartbeat);
      controllers.delete(run.id);
    }
  }

  async function loop() {
    const backoff = createIdleBackoff(pollIntervals);
    while (!stopping) {
      // Capture the signal before querying so a local enqueue can wake a slot
      // even if the empty claim query was already in flight.
      const { signal } = idleWake;
      let run;
      try {
        run = await store.claimNext(workerId, leaseMs);
      } catch (error) {
        console.error("[agent-runtime] claim query failed", error);
      }
      if (!run) {
        await backoff.wait(signal);
        continue;
      }
      backoff.reset();
      await execute(run);
    }
  }

  return {
    async start() {
      await store.recoverStaleRuns();
      for (let index = 0; index < concurrency; index += 1) loops.push(loop());
    },

    wake() {
      if (stopping) return;
      idleWake.abort();
      idleWake = new AbortController();
    },

    async stop(graceMs = 30_000) {
      stopping = true;
      idleWake.abort();
      const drained = Promise.allSettled(loops);
      const timer = new AbortController();
      try {
        if (await Promise.race([drained, delay(graceMs, "timeout", { signal: timer.signal })]) === "timeout") {
          for (const controller of controllers.values()) controller.abort("shutdown");
          await Promise.race([drained, delay(5_000, undefined, { signal: timer.signal })]);
        }
      } finally {
        timer.abort();
      }
    },

    activeCount() {
      return controllers.size;
    },
  };
}
