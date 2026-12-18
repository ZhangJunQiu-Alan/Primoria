// In-process tutor runtime: the web app's functions create, execute and
// stream tutor runs directly, with no separate Agent server. Durability is
// unchanged: the run row, its lease and every AG-UI event live in Postgres
// (agent_runtime.*), so a stream can reconnect from any instance and a run
// that never started is picked up by the job executor.
import { randomUUID } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import { EventSchemas, MessageSchema, RunAgentInputSchema } from "@ag-ui/core";
import { exceedsAgentInputArrayLimit } from "@primoria/contracts/agent-input-limits";
import { createPrimoriaGraph } from "../graph.mjs";
import { createAgentCheckpointer } from "./checkpointer.mjs";
import { createRunStore } from "./run-store.mjs";

export { resolveRunRetentionDays } from "./run-store.mjs";
import { executeClaimedRun, RUN_ABORT } from "./runner.mjs";

export { RUN_ABORT } from "./runner.mjs";
export { resolveTutorModel } from "../model.mjs";

export const TUTOR_RUN_LEASE_MS = 30_000;
const TERMINAL = new Set(["completed", "failed", "cancelled"]);
const GLOBAL_KEY = "__primoria_inline_tutor_runtime__";

/**
 * @typedef {{ controller: AbortController, ownerId: string, clientThreadId: string | null }} LocalRun
 * @typedef {{ store: ReturnType<typeof createRunStore>, checkpointer: ReturnType<typeof createAgentCheckpointer>, graph: any, workerId: string, local: Map<string, LocalRun> }} InlineRuntime
 */

/** @returns {InlineRuntime} */
function runtime() {
  const globalAny = /** @type {Record<string, InlineRuntime | undefined>} */ (/** @type {unknown} */ (globalThis));
  const existing = globalAny[GLOBAL_KEY];
  if (existing) return existing;
  const databaseUrl = process.env.DATABASE_URL;
  if (!databaseUrl) throw new Error("DATABASE_URL is required for the tutor runtime");
  const created = {
    store: createRunStore(databaseUrl),
    checkpointer: createAgentCheckpointer(databaseUrl),
    graph: null,
    workerId: `inline_${process.pid}_${randomUUID()}`,
    local: new Map(),
  };
  globalAny[GLOBAL_KEY] = created;
  return created;
}

/** @param {InlineRuntime} rt */
function graphFor(rt) {
  rt.graph ??= createPrimoriaGraph({ checkpointer: rt.checkpointer });
  return rt.graph;
}

/** @param {string} code @param {string} message */
function codedError(code, message) {
  return Object.assign(new Error(message), { code });
}

/**
 * Validate a prepared AG-UI run input exactly as the Agent server did.
 * @param {unknown} input
 */
export function parseTutorRunInput(input) {
  if (exceedsAgentInputArrayLimit(input)) throw codedError("agent_input_too_large", "Agent input is too large");
  const parsed = RunAgentInputSchema.safeParse(input);
  if (!parsed.success) throw codedError("invalid_agent_input", "Invalid agent input");
  return storable(parsed.data);
}

/** The input as Postgres jsonb can store it: NUL characters and lone
 * surrogate halves are valid JSON but rejected by jsonb, and a message that
 * carries one would fail this run and every later run of the conversation.
 * @template T @param {T} value @returns {T} */
function storable(value) {
  if (typeof value === "string") {
    return /** @type {T} */ (/** @type {unknown} */ (value.replace(/\u0000/g, "").toWellFormed()));
  }
  if (Array.isArray(value)) return /** @type {T} */ (/** @type {unknown} */ (value.map(storable)));
  if (value && typeof value === "object") {
    /** @type {Record<string, unknown>} */
    const result = {};
    for (const [key, entry] of Object.entries(value)) {
      // Keys are never rewritten (two keys could become one, and a later one
      // overwrite a field the server set): an unstorable key is refused.
      if (key.includes("\u0000") || !key.isWellFormed()) throw codedError("invalid_agent_input", "Invalid agent input");
      result[key] = storable(entry);
    }
    return /** @type {T} */ (/** @type {unknown} */ (result));
  }
  return value;
}

/**
 * Create (or find) the run for this input. A run this call created is
 * claimed with it and executed in this process; the returned execution
 * promise must be kept alive by the caller (after()/waitUntil) until it
 * settles, and it never rejects. A repeated request for an existing run only
 * watches it (execution null): the request that created it, or the job
 * executor, runs it, so no other request's signal or deadline can end it.
 * @param {any} input @param {string} ownerId
 * @param {{ signal?: AbortSignal, requestedAt?: number }} [options]
 */
export async function startTutorRun(input, ownerId, options = {}) {
  const rt = runtime();
  // Build the graph first: a configuration error must not leave a claimed
  // run waiting for its lease to expire.
  const graph = graphFor(rt);
  // A stop pressed while this request was being prepared is decided here:
  // the run is then created cancelled. A new run is created claimed by this
  // instance, so no other executor sees it queued.
  const run = await rt.store.ensureRun(input, ownerId, {
    requestedAtMs: options.requestedAt,
    claim: { workerId: rt.workerId, leaseMs: TUTOR_RUN_LEASE_MS },
  });
  const created = Boolean(run.created);
  if (run.claimed) return { runId: run.id, created, execution: executeLocally(rt, graph, run, options.signal) };
  return { runId: run.id, created, execution: null };
}

/**
 * Run a requeued run again in this request once its retry delay has passed,
 * so a transient model error does not wait for the job executor. Resolves
 * null when the run is no longer queued here (finished, stopped, or claimed
 * by an executor, whose events the stream reads all the same).
 * @param {string} runId @param {string} ownerId @param {{ signal?: AbortSignal }} [options]
 */
export async function resumeTutorRun(runId, ownerId, options = {}) {
  const rt = runtime();
  for (let attempt = 0; attempt < 3; attempt += 1) {
    const run = await rt.store.getRun(runId, ownerId);
    if (!run || run.status !== "queued") return null;
    const waitMs = Math.max(0, new Date(run.next_attempt_at).getTime() - Date.now()) + 100 * attempt;
    try {
      if (waitMs > 0) await delay(waitMs, undefined, { signal: options.signal });
    } catch {
      return null;
    }
    const claimed = await rt.store.claimRun(runId, rt.workerId, TUTOR_RUN_LEASE_MS);
    if (claimed) return executeLocally(rt, graphFor(rt), claimed, options.signal);
  }
  return null;
}

/**
 * Execute a claimed run, registered so a stop handled by this instance aborts
 * it at once (other instances reach it through the run row's heartbeat).
 * @param {InlineRuntime} rt @param {any} graph @param {any} run @param {AbortSignal | undefined} signal
 */
function executeLocally(rt, graph, run, signal) {
  const controller = new AbortController();
  rt.local.set(run.id, {
    controller,
    ownerId: run.owner_id,
    clientThreadId: run.input?.state?.primoria_client_thread_id ?? null,
  });
  const combined = signal ? AbortSignal.any([signal, controller.signal]) : controller.signal;
  return executeClaimedRun({ store: rt.store, graph, run, leaseMs: TUTOR_RUN_LEASE_MS, signal: combined })
    .then((outcome) => releaseIfFinished(rt, run.id, outcome))
    .finally(() => rt.local.delete(run.id));
}

const FINISHED_OUTCOMES = new Set(["completed", "cancelled", "failed"]);

/** A run that ended releases its checkpoints and image data right away (the
 * sweep releases any it misses). Never changes the outcome.
 * @template {string} O
 * @param {InlineRuntime} rt @param {string} runId @param {O} outcome @returns {Promise<O>} */
async function releaseIfFinished(rt, runId, outcome) {
  if (!FINISHED_OUTCOMES.has(outcome)) return outcome;
  try {
    await rt.store.releaseFinishedRun(runId);
  } catch (error) {
    console.warn("[agent-runtime] could not release a finished run", { runId, error: error instanceof Error ? error.message : String(error) });
  }
  return outcome;
}

/** @param {InlineRuntime} rt @param {(entry: LocalRun, runId: string) => boolean} match */
function abortLocal(rt, match) {
  for (const [runId, entry] of rt.local) {
    if (match(entry, runId)) entry.controller.abort(RUN_ABORT.cancelled);
  }
}

/** @param {number} ms @param {AbortSignal | undefined} signal */
function sleep(ms, signal) {
  return new Promise((resolve) => {
    if (signal?.aborted) return resolve(undefined);
    const timer = setTimeout(done, ms);
    function done() {
      clearTimeout(timer);
      signal?.removeEventListener("abort", done);
      resolve(undefined);
    }
    signal?.addEventListener("abort", done, { once: true });
  });
}

/**
 * Yield the run's AG-UI events from the event log until the run is terminal
 * and drained, the signal aborts, or the deadline passes (then a RUN_ERROR is
 * yielded so the client is not left waiting).
 * @param {string} runId @param {string} ownerId
 * `cancelOnDeadline: false` (a request that only watches the run) ends its
 * own stream at the deadline and leaves the run alone.
 * @param {{ signal?: AbortSignal, deadlineAt?: number, afterId?: number, cancelOnDeadline?: boolean }} [options]
 * @returns {AsyncGenerator<Record<string, any>>}
 */
export async function* streamTutorRunEvents(runId, ownerId, options = {}) {
  const { store } = runtime();
  let afterId = options.afterId ?? 0;
  let pollMs = 50;
  let deadlineRechecked = false;
  while (!options.signal?.aborted) {
    const batch = await store.readStreamBatch(runId, afterId, ownerId);
    if (!batch) throw codedError("not_found", "Agent run not found");
    const events = Array.isArray(batch.events) ? batch.events : [];
    for (const row of events) {
      afterId = Number(row.id);
      // Same validation the AG-UI HTTP client applied to each SSE event.
      const event = EventSchemas.parse(row.event);
      yield event;
      // A run has one terminal event; nothing after it is the learner's.
      if (event.type === "RUN_FINISHED" || event.type === "RUN_ERROR") return;
    }
    if (TERMINAL.has(batch.status)) {
      // An ended run's log is complete: drain it, never time it out.
      if (events.length < 200) return;
      continue;
    }
    if (options.deadlineAt !== undefined && Date.now() >= options.deadlineAt) {
      // The learner is told the run ended, so it must not finish later
      // unseen: stop it (a requeued run would otherwise run again). When the
      // run ended between the read and the stop, read its own ending instead.
      if (!deadlineRechecked && options.cancelOnDeadline !== false) {
        deadlineRechecked = true;
        const cancelled = await cancelAtDeadline(runId, ownerId);
        if (cancelled === false) continue;
      }
      yield EventSchemas.parse({ type: "RUN_ERROR", message: "The tutor took too long to respond. Please retry.", code: "timeout" });
      return;
    }
    await sleep(pollMs, options.signal);
    pollMs = events.length > 0 ? 50 : Math.min(1_000, pollMs * 2);
  }
}

/**
 * The messages of a restored conversation that a client accepts: each must
 * match AG-UI's message schema (one malformed stored row would otherwise make
 * the client reject the whole snapshot), and a tool result needs the
 * assistant tool call it answers.
 * @param {readonly unknown[]} messages
 * @returns {any[]}
 */
export function snapshotMessages(messages) {
  const valid = messages.filter((message) => MessageSchema.safeParse(message).success);
  const callIds = new Set(valid.flatMap((/** @type {any} */ message) =>
    message.role === "assistant" && Array.isArray(message.toolCalls) ? message.toolCalls.map((/** @type {any} */ call) => call.id) : []));
  return valid.filter((/** @type {any} */ message) => message.role !== "tool" || callIds.has(message.toolCallId));
}

/** Stop a run whose stream reached its deadline: true when stopped, false
 * when it had already ended, null when the stop could not be recorded (it is
 * tried a few times; a run left queued is then logged, and the sweep's stale
 * recovery still ends it if it never runs).
 * @param {string} runId @param {string} ownerId @returns {Promise<boolean | null>} */
async function cancelAtDeadline(runId, ownerId) {
  for (let attempt = 0; attempt < 3; attempt += 1) {
    try {
      return await cancelTutorRun(runId, ownerId);
    } catch (error) {
      if (attempt === 2) {
        console.error("[agent-runtime] could not stop a run at its stream deadline", {
          runId,
          error: error instanceof Error ? error.message : String(error),
        });
        return null;
      }
      await delay(200 * (attempt + 1));
    }
  }
  return null;
}

/** @param {string} runId @param {string} ownerId */
export async function cancelTutorRun(runId, ownerId) {
  const rt = runtime();
  const cancelled = await rt.store.cancel(runId, ownerId);
  if (cancelled) abortLocal(rt, (entry, id) => id === runId && entry.ownerId === ownerId);
  return cancelled;
}

/** @param {string} ownerId @param {string} clientThreadId @param {number} [requestedAt] */
export async function cancelTutorRunsForClientThread(ownerId, clientThreadId, requestedAt = Date.now()) {
  const rt = runtime();
  const cancelled = new Set(await rt.store.cancelActiveForClientThread(ownerId, clientThreadId, requestedAt));
  // Only the runs the stop covered: a newer message on the thread keeps going.
  if (cancelled.size > 0) abortLocal(rt, (_entry, id) => cancelled.has(id));
  return cancelled.size;
}

/**
 * Job-executor entry: claim the oldest due run (a retry, or one whose request
 * died before claiming it). Null when there is none.
 * @param {string} workerId
 */
export function claimNextTutorRun(workerId) {
  return runtime().store.claimNext(workerId, TUTOR_RUN_LEASE_MS);
}

/**
 * Execute a run claimed by claimNextTutorRun. Never throws.
 * @param {any} run @param {{ signal?: AbortSignal }} [options]
 */
export function executeTutorRun(run, options = {}) {
  const rt = runtime();
  return executeLocally(rt, graphFor(rt), run, options.signal);
}

/** Requeue (no output yet) or fail (output began) runs whose lease expired. */
export function recoverStaleTutorRuns() {
  return runtime().store.recoverStaleRuns();
}

/** @param {number} retentionDays */
export function pruneTutorRuns(retentionDays) {
  return runtime().store.prune(retentionDays);
}

/** Release finished runs' checkpoints and inline image data.
 * @param {number} [maxRuns] */
export function compactFinishedTutorRuns(maxRuns) {
  return runtime().store.compactFinishedRuns(maxRuns);
}
