import { createHash, randomUUID } from "node:crypto";
import postgres from "postgres";
import { postgresJsSslOption } from "@primoria/contracts/database-ssl";
import { getAgentDatabasePoolMax } from "./checkpointer.mjs";


/** Days finished tutor runs are kept (AGENT_RUN_RETENTION_DAYS, default 30).
 * @param {unknown} [value] */
export function resolveRunRetentionDays(value = process.env.AGENT_RUN_RETENTION_DAYS) {
  const days = Math.floor(Number(value ?? 30));
  return Number.isFinite(days) && days >= 1 ? days : 30;
}

const CANCELLED_EVENT = Object.freeze({ type: "RUN_ERROR", message: "Run cancelled", code: "cancelled" });

/** @param {any} input */
function inputHash(input) {
  return createHash("sha256").update(JSON.stringify(input)).digest("hex");
}

/** @param {any} input */
function ownerIdFromInput(input) {
  return input?.state?.primoria_owner_id
    ?? input?.state?.user_id
    ?? input?.forwardedProps?.config?.configurable?.primoria_owner_id
    ?? input?.forwardedProps?.config?.metadata?.primoria_owner_id
    ?? null;
}

/** @param {any} input */
function clientThreadIdOf(input) {
  const id = input?.state?.primoria_client_thread_id;
  return typeof id === "string" && id ? id : null;
}

/** Run creation and stop requests for one learner's chat thread take this
 * lock first, so each sees the other either wholly before or wholly after.
 * @param {any} tx @param {string} ownerId @param {string} clientThreadId */
function lockClientThread(tx, ownerId, clientThreadId) {
  return tx`select pg_advisory_xact_lock(hashtextextended(${`primoria:thread-stop:${ownerId}:${clientThreadId}`}, 0))`;
}

/** The executing run, locked, while its lease is live: the lease is checked
 * against the clock once the lock is held, since waiting for the lock (an
 * event write holds it without changing the row) may outlast the lease, and a
 * condition in the locking query itself is decided before that wait.
 * @param {any} tx @param {string} runId @param {string} leaseToken */
async function lockLiveRun(tx, runId, leaseToken) {
  const [run] = await tx`
    select attempts, max_attempts, cancel_requested_at is not null as cancel_requested
    from agent_runtime.runs
    where id = ${runId} and status = 'running' and lease_token = ${leaseToken}
    for update
  `;
  if (!run) return null;
  const [lease] = await tx`select lease_expires_at > clock_timestamp() as live from agent_runtime.runs where id = ${runId}`;
  return lease?.live === true ? run : null;
}

/** @param {number | undefined} value */
function timestampSeconds(value) {
  return (Number.isFinite(value) ? Number(value) : Date.now()) / 1000;
}

const RELEASED_IMAGE_TEXT = "[An image the learner attached; its data is not kept after the run.]";

/** @param {any} part */
function isInlineImage(part) {
  return part?.type === "image" && part.source?.type === "data";
}

/** A finished run's input without inline image data (the same object when it
 * has none).
 * @param {any} input */
function withoutInlineImages(input) {
  if (!Array.isArray(input?.messages)) return input;
  if (!input.messages.some((/** @type {any} */ message) => Array.isArray(message?.content) && message.content.some(isInlineImage))) {
    return input;
  }
  return {
    ...input,
    messages: input.messages.map((/** @type {any} */ message) => Array.isArray(message?.content)
      ? {
          ...message,
          content: message.content.map((/** @type {any} */ part) => isInlineImage(part)
            ? { type: "text", text: RELEASED_IMAGE_TEXT }
            : part),
        }
      : message),
  };
}

/** @param {string | undefined} [databaseUrl] */
export function createRunStore(databaseUrl = process.env.DATABASE_URL) {
  if (!databaseUrl) throw new Error("DATABASE_URL is required for Agent runtime persistence");
  const ssl = postgresJsSslOption();
  const sql = postgres(databaseUrl, {
    max: getAgentDatabasePoolMax(databaseUrl),
    prepare: false,
    idle_timeout: 20,
    onnotice: () => {},
    ...(ssl !== undefined ? { ssl } : {}),
    ...(!process.env.PGMAX_LIFETIME && !/[?&]max_lifetime=/.test(databaseUrl)
      ? { max_lifetime: 7_200 + Math.floor(Math.random() * 7_200) }
      : {}),
  });

  /** Release the finished runs among `ids` (see compactFinishedRuns).
   * @param {string[]} ids */
  async function releaseRuns(ids) {
    // Inline image data is found by its shape, whatever the input's size.
    const finished = await sql`
      select id,
        input @? '$.messages[*].content[*] ? (@.type == "image" && @.source.type == "data")' as has_images
      from agent_runtime.runs
      where id = any(${ids}::text[]) and released_at is null and status in ('completed', 'failed', 'cancelled')
    `;
    if (finished.length === 0) return;
    const finishedIds = finished.map((row) => row.id);
    await sql.begin(async (tx) => {
      await tx`delete from agent_runtime.checkpoint_writes where thread_id = any(${finishedIds}::text[])`;
      await tx`delete from agent_runtime.checkpoint_blobs where thread_id = any(${finishedIds}::text[])`;
      await tx`delete from agent_runtime.checkpoints where thread_id = any(${finishedIds}::text[])`;
    });
    for (const row of finished) {
      if (!row.has_images) {
        await sql`update agent_runtime.runs set released_at = now() where id = ${row.id} and released_at is null`;
        continue;
      }
      const [current] = await sql`select input from agent_runtime.runs where id = ${row.id} and released_at is null`;
      if (!current) continue;
      const compacted = withoutInlineImages(current.input);
      if (compacted === current.input) {
        await sql`update agent_runtime.runs set released_at = now() where id = ${row.id} and released_at is null`;
      } else {
        await sql`update agent_runtime.runs set input = ${sql.json(compacted)}, released_at = now() where id = ${row.id} and released_at is null`;
      }
    }
  }

  return {
    async close() {
      await sql.end({ timeout: 5 });
    },

    async ping() {
      await sql`select 1 from agent_runtime.runs limit 1`;
    },

    /** Create (or find) the run for this input. A run whose request arrived
     * before the learner stopped its chat thread is created cancelled, so no
     * executor can ever claim it. With `claim`, a new run is created already
     * claimed by that worker (`claimed: true` on the result).
     * @param {any} input @param {string | null} [expectedOwnerId]
     * @param {{ requestedAtMs?: number, claim?: { workerId: string, leaseMs: number } }} [options] */
    async ensureRun(input, expectedOwnerId = ownerIdFromInput(input), options = {}) {
      if (!expectedOwnerId) throw Object.assign(new Error("Agent run owner is required"), { code: "owner_required" });
      const hash = inputHash(input);
      const maxAttempts = Math.max(1, Number(process.env.AGENT_RUN_MAX_ATTEMPTS ?? 2));
      const requestedAt = timestampSeconds(options.requestedAtMs);
      const clientThreadId = clientThreadIdOf(input);
      const claim = options.claim ?? null;
      const leaseSeconds = claim ? Math.max(5, Math.ceil(claim.leaseMs / 1000)) : 0;
      const leaseToken = claim ? randomUUID() : null;
      const run = await sql.begin(async (tx) => {
        let stopped = false;
        if (clientThreadId) {
          await lockClientThread(tx, expectedOwnerId, clientThreadId);
          const [stop] = await tx`
            select 1 from agent_runtime.thread_stops
            where owner_id = ${expectedOwnerId} and client_thread_id = ${clientThreadId}
              and requested_at >= to_timestamp(${requestedAt})
          `;
          stopped = Boolean(stop);
        }
        // A run the caller claims is never visible as queued, so no other
        // executor can take it between creation and claim.
        const claimNow = Boolean(claim) && !stopped;
        const inserted = await tx`
          insert into agent_runtime.runs (
            id, thread_id, owner_id, input, input_hash, max_attempts, requested_at,
            status, cancel_requested_at, completed_at,
            attempts, lease_owner, lease_token, lease_expires_at, heartbeat_at, started_at
          )
          values (
            ${input.runId}, ${input.threadId}, ${expectedOwnerId}, ${tx.json(input)}, ${hash}, ${maxAttempts},
            to_timestamp(${requestedAt}),
            case when ${stopped}::boolean then 'cancelled' when ${claimNow}::boolean then 'running' else 'queued' end,
            case when ${stopped}::boolean then now() end,
            case when ${stopped}::boolean then now() end,
            case when ${claimNow}::boolean then 1 else 0 end,
            case when ${claimNow}::boolean then ${claim?.workerId ?? null}::text end,
            case when ${claimNow}::boolean then ${leaseToken}::text end,
            case when ${claimNow}::boolean then now() + (${leaseSeconds} * interval '1 second') end,
            case when ${claimNow}::boolean then now() end,
            case when ${claimNow}::boolean then now() end
          )
          on conflict (id) do nothing
          returning id
        `;
        if (inserted[0] && stopped) {
          await tx`insert into agent_runtime.events (run_id, event) values (${input.runId}, ${tx.json(CANCELLED_EVENT)})`;
        }
        const [row] = await tx`select * from agent_runtime.runs where id = ${input.runId}`;
        return row ? /** @type {any} */ ({ ...row, created: Boolean(inserted[0]), claimed: Boolean(inserted[0]) && claimNow }) : null;
      });
      if (!run) throw new Error("Agent run could not be created");
      if (run.owner_id !== expectedOwnerId) {
        throw Object.assign(new Error("runId belongs to another owner"), { code: "owner_mismatch" });
      }
      if (run.input_hash !== hash) {
        throw Object.assign(new Error("runId was already used for a different request"), { code: "run_id_conflict" });
      }
      return run;
    },

    /** @param {string} runId @param {string | null} [ownerId] */
    async getRun(runId, ownerId = null) {
      const ownerFilter = ownerId ? sql`and owner_id = ${ownerId}` : sql``;
      const [run] = await sql`select * from agent_runtime.runs where id = ${runId} ${ownerFilter}`;
      return run ?? null;
    },

    /** @param {string} runId @param {number} [afterId] @param {string | null} [ownerId] */
    async listEvents(runId, afterId = 0, ownerId = null) {
      const ownerFilter = ownerId
        ? sql`and exists (select 1 from agent_runtime.runs r where r.id = run_id and r.owner_id = ${ownerId})`
        : sql``;
      return sql`
        select id, event, created_at
        from agent_runtime.events
        where run_id = ${runId} and id > ${afterId} ${ownerFilter}
        order by id asc
        limit 200
      `;
    },

    /** @param {string} runId @param {number} afterId @param {string} ownerId */
    async readStreamBatch(runId, afterId, ownerId) {
      const [row] = await sql`
        select r.id, r.status,
          coalesce((
            select jsonb_agg(jsonb_build_object('id', e.id, 'event', e.event, 'created_at', e.created_at) order by e.id)
            from (
              select id, event, created_at
              from agent_runtime.events
              where run_id = r.id and id > ${afterId}
              order by id asc
              limit 200
            ) e
          ), '[]'::jsonb) as events
        from agent_runtime.runs r
        where r.id = ${runId} and r.owner_id = ${ownerId}
      `;
      return row ?? null;
    },

    /** @param {string} workerId @param {number} leaseMs */
    async claimNext(workerId, leaseMs) {
      const leaseToken = randomUUID();
      const leaseSeconds = Math.max(5, Math.ceil(leaseMs / 1000));
      const rows = await sql`
        with candidate as (
          select id
          from agent_runtime.runs
          where status = 'queued' and next_attempt_at <= now()
          order by created_at asc
          for update skip locked
          limit 1
        )
        update agent_runtime.runs r
        set status = 'running',
            attempts = attempts + 1,
            lease_owner = ${workerId},
            lease_token = ${leaseToken},
            lease_expires_at = now() + (${leaseSeconds} * interval '1 second'),
            heartbeat_at = now(),
            started_at = coalesce(started_at, now()),
            updated_at = now()
        from candidate
        where r.id = candidate.id
        returning r.*
      `;
      return rows[0] ?? null;
    },

    /** Claim one specific queued run (the one a request just created), so
     * the request can execute it in-process. Null if another executor has it
     * or it is not due.
     * @param {string} runId @param {string} workerId @param {number} leaseMs */
    async claimRun(runId, workerId, leaseMs) {
      const leaseToken = randomUUID();
      const leaseSeconds = Math.max(5, Math.ceil(leaseMs / 1000));
      const rows = await sql`
        with candidate as (
          select id
          from agent_runtime.runs
          where id = ${runId} and status = 'queued' and next_attempt_at <= now()
          for update skip locked
        )
        update agent_runtime.runs r
        set status = 'running',
            attempts = attempts + 1,
            lease_owner = ${workerId},
            lease_token = ${leaseToken},
            lease_expires_at = now() + (${leaseSeconds} * interval '1 second'),
            heartbeat_at = now(),
            started_at = coalesce(started_at, now()),
            updated_at = now()
        from candidate
        where r.id = candidate.id
        returning r.*
      `;
      return rows[0] ?? null;
    },

    /** Stop the learner's chat thread: record the stop, and cancel the runs
     * whose request arrived at or before it (a newer message on the thread is
     * left alone). Works from any instance: an executing run sees the stop on
     * its next write or heartbeat. Returns the ids of the runs it cancelled.
     * @param {string} ownerId @param {string} clientThreadId @param {number} [requestedAtMs]
     * @returns {Promise<string[]>} */
    async cancelActiveForClientThread(ownerId, clientThreadId, requestedAtMs = Date.now()) {
      const requestedAt = timestampSeconds(requestedAtMs);
      return sql.begin(async (tx) => {
        await lockClientThread(tx, ownerId, clientThreadId);
        // A run created after this commits finds the stop (ensureRun).
        await tx`
          insert into agent_runtime.thread_stops (owner_id, client_thread_id, requested_at)
          values (${ownerId}, ${clientThreadId}, to_timestamp(${requestedAt}))
          on conflict (owner_id, client_thread_id)
          do update set requested_at = greatest(agent_runtime.thread_stops.requested_at, excluded.requested_at)
        `;
        const rows = await tx`
          update agent_runtime.runs
          set cancel_requested_at = coalesce(cancel_requested_at, now()),
              status = case when status = 'queued' then 'cancelled' else status end,
              completed_at = case when status = 'queued' then now() else completed_at end,
              updated_at = now()
          where owner_id = ${ownerId}
            and status in ('queued', 'running')
            and input->'state'->>'primoria_client_thread_id' = ${clientThreadId}
            and (requested_at is null or requested_at <= to_timestamp(${requestedAt}))
          returning id, status
        `;
        for (const row of rows) {
          if (row.status === "cancelled") {
            await tx`insert into agent_runtime.events (run_id, event) values (${row.id}, ${tx.json(CANCELLED_EVENT)})`;
          }
        }
        return rows.map((row) => String(row.id));
      });
    },

    /** Append one event while the lease is live and no stop was requested.
     * The run row is locked for the insert, so stale-run recovery (which locks
     * the same row) sees either no event or the committed event, never a
     * half-decided state. One statement (it runs per streamed event): the
     * materialized CTE takes the lock, and the lease is compared with the
     * clock only for the row it returns, i.e. after any wait for that lock.
     * @param {string} runId @param {string} leaseToken @param {Record<string, any>} event */
    async appendEvent(runId, leaseToken, event) {
      const rows = await sql`
        with run as materialized (
          select id, lease_expires_at from agent_runtime.runs
          where id = ${runId} and status = 'running' and lease_token = ${leaseToken}
            and cancel_requested_at is null
          for update
        )
        insert into agent_runtime.events (run_id, event)
        select id, ${sql.json(event)} from run
        where lease_expires_at > clock_timestamp()
        returning id
      `;
      if (rows[0]) return Number(rows[0].id);
      const [run] = await sql`
        select status, cancel_requested_at is not null as cancel_requested
        from agent_runtime.runs where id = ${runId} and lease_token = ${leaseToken}
      `;
      if (run?.status === "running" && run.cancel_requested) {
        throw Object.assign(new Error("Agent run was cancelled"), { code: "run_cancelled" });
      }
      throw Object.assign(new Error("Agent run lease was lost while writing an event"), { code: "lease_lost" });
    },

    /** Executor writes (heartbeat, finish, markCancelled, fail, appendEvent)
     * need a live lease: once it lapses the run belongs to stale-run recovery,
     * and a late executor is told it lost the run.
     * @param {string} runId @param {string} leaseToken @param {number} leaseMs */
    async heartbeat(runId, leaseToken, leaseMs) {
      const leaseSeconds = Math.max(5, Math.ceil(leaseMs / 1000));
      // As appendEvent: the lease is compared with the clock after the lock,
      // and extended from that moment.
      const rows = await sql`
        with run as materialized (
          select id, lease_expires_at from agent_runtime.runs
          where id = ${runId} and status = 'running' and lease_token = ${leaseToken}
          for update
        )
        update agent_runtime.runs as target
        set heartbeat_at = clock_timestamp(),
            lease_expires_at = clock_timestamp() + (${leaseSeconds} * interval '1 second'),
            updated_at = clock_timestamp()
        from run
        where target.id = run.id and run.lease_expires_at > clock_timestamp()
        returning target.cancel_requested_at
      `;
      return rows[0] ? { active: true, cancelRequested: Boolean(rows[0].cancel_requested_at) } : { active: false, cancelRequested: false };
    },

    /** Complete the run, or record it as cancelled when a stop arrived first.
     * @param {string} runId @param {string} leaseToken @param {Record<string, any>} event
     * @returns {Promise<"completed" | "cancelled" | "lost">} */
    async finish(runId, leaseToken, event) {
      return sql.begin(async (tx) => {
        if (!(await lockLiveRun(tx, runId, leaseToken))) return "lost";
        const rows = await tx`
          update agent_runtime.runs
          set status = case when cancel_requested_at is null then 'completed' else 'cancelled' end,
              completed_at = now(), updated_at = now(),
              lease_owner = null, lease_token = null, lease_expires_at = null
          where id = ${runId}
          returning status
        `;
        if (!rows[0]) return "lost";
        const terminal = rows[0].status === "cancelled" ? CANCELLED_EVENT : event;
        await tx`insert into agent_runtime.events (run_id, event) values (${runId}, ${tx.json(terminal)})`;
        return rows[0].status;
      });
    },

    /** @param {string} runId @param {string | null} [ownerId] */
    async cancel(runId, ownerId = null) {
      const ownerFilter = ownerId ? sql`and owner_id = ${ownerId}` : sql``;
      return sql.begin(async (tx) => {
        const rows = await tx`
          update agent_runtime.runs
          set cancel_requested_at = now(),
              status = case when status = 'queued' then 'cancelled' else status end,
              completed_at = case when status = 'queued' then now() else completed_at end,
              updated_at = now()
          where id = ${runId} and status in ('queued', 'running') ${ownerFilter}
          returning id, status
        `;
        if (!rows[0]) return false;
        if (rows[0].status === "cancelled") {
          await tx`insert into agent_runtime.events (run_id, event) values (${runId}, ${tx.json(CANCELLED_EVENT)})`;
        }
        return true;
      });
    },

    /** @param {string} runId @param {string} leaseToken */
    async markCancelled(runId, leaseToken) {
      return sql.begin(async (tx) => {
        if (!(await lockLiveRun(tx, runId, leaseToken))) return false;
        await tx`
          update agent_runtime.runs
          set status = 'cancelled', completed_at = now(), updated_at = now(),
              lease_owner = null, lease_token = null, lease_expires_at = null
          where id = ${runId}
        `;
        await tx`insert into agent_runtime.events (run_id, event) values (${runId}, ${tx.json(CANCELLED_EVENT)})`;
        return true;
      });
    },

    /** A stop request wins over a failure: the run ends cancelled, never
     * requeued.
     * @param {string} runId @param {string} leaseToken @param {unknown} error @param {boolean} retryable */
    async fail(runId, leaseToken, error, retryable) {
      const message = error instanceof Error ? error.message : String(error);
      const category = retryable ? "transient" : "permanent";
      return sql.begin(async (tx) => {
        const run = await lockLiveRun(tx, runId, leaseToken);
        if (!run) return "lost";
        // Counted once the row is locked: event writers take the same lock.
        const [{ emitted_events: emittedEvents }] = await tx`
          select count(*)::int as emitted_events from agent_runtime.events
          where run_id = ${runId} and event->>'type' <> 'RUN_STARTED'
        `;
        if (run.cancel_requested) {
          await tx`
            update agent_runtime.runs
            set status = 'cancelled', completed_at = now(), last_error = ${message}, updated_at = now(),
                lease_owner = null, lease_token = null, lease_expires_at = null
            where id = ${runId}
          `;
          await tx`insert into agent_runtime.events (run_id, event) values (${runId}, ${tx.json(CANCELLED_EVENT)})`;
          return "cancelled";
        }
        const canRetry = retryable && run.attempts < run.max_attempts && Number(emittedEvents) === 0;
        if (canRetry) {
          const delaySeconds = Math.min(30, 2 ** Math.max(0, run.attempts - 1));
          await tx`
            update agent_runtime.runs
            set status = 'queued', next_attempt_at = now() + (${delaySeconds} * interval '1 second'),
                last_error = ${message}, error_category = ${category}, updated_at = now(),
                lease_owner = null, lease_token = null, lease_expires_at = null
            where id = ${runId}
          `;
          return "queued";
        }
        await tx`insert into agent_runtime.events (run_id, event) values (
          ${runId},
          ${tx.json({ type: "RUN_ERROR", message: "Agent run failed. Please try again.", code: category })}
        )`;
        await tx`
          update agent_runtime.runs
          set status = 'failed', completed_at = now(), last_error = ${message}, error_category = ${category},
              updated_at = now(), lease_owner = null, lease_token = null, lease_expires_at = null
          where id = ${runId}
        `;
        return "failed";
      });
    },

    /** Requeue (no output yet) or end runs whose lease expired. Each run is
     * decided under its row lock, which event writers also take, so output
     * written by a late executor is always counted.
     * @returns {Promise<number>} */
    async recoverStaleRuns() {
      const stale = await sql`select id from agent_runtime.runs where status = 'running' and lease_expires_at < now()`;
      let recovered = 0;
      for (const { id } of stale) {
        const changed = await sql.begin(async (tx) => {
          const [run] = await tx`
            select attempts, max_attempts, cancel_requested_at is not null as cancel_requested
            from agent_runtime.runs
            where id = ${id} and status = 'running' and lease_expires_at < now()
            for update
          `;
          if (!run) return false;
          const [{ emitted }] = await tx`
            select count(*)::int as emitted from agent_runtime.events
            where run_id = ${id} and event->>'type' <> 'RUN_STARTED'
          `;
          if (run.cancel_requested) {
            await tx`
              update agent_runtime.runs
              set status = 'cancelled', completed_at = now(), updated_at = now(),
                  lease_owner = null, lease_token = null, lease_expires_at = null
              where id = ${id}
            `;
            await tx`insert into agent_runtime.events (run_id, event) values (${id}, ${tx.json(CANCELLED_EVENT)})`;
            return true;
          }
          if (Number(emitted) === 0 && run.attempts < run.max_attempts) {
            await tx`
              update agent_runtime.runs
              set status = 'queued', next_attempt_at = now(), updated_at = now(),
                  lease_owner = null, lease_token = null, lease_expires_at = null,
                  last_error = 'Agent process stopped before producing output', error_category = 'interrupted'
              where id = ${id}
            `;
            return true;
          }
          await tx`
            update agent_runtime.runs
            set status = 'failed', completed_at = now(), updated_at = now(),
                lease_owner = null, lease_token = null, lease_expires_at = null,
                last_error = 'Agent process stopped after output began', error_category = 'interrupted'
            where id = ${id}
          `;
          await tx`insert into agent_runtime.events (run_id, event) values (
            ${id},
            ${tx.json({ type: "RUN_ERROR", message: "Agent run was interrupted. Please retry.", code: "interrupted" })}
          )`;
          return true;
        });
        if (changed) recovered += 1;
      }
      return recovered;
    },

    async statusSummary() {
      const counts = await sql`select status, count(*)::int as count from agent_runtime.runs group by status order by status`;
      const [queue] = await sql`
        select extract(epoch from (now() - min(created_at)))::int as oldest_queued_seconds
        from agent_runtime.runs where status = 'queued'
      `;
      const [leases] = await sql`
        select count(*)::int as stale_leases
        from agent_runtime.runs where status = 'running' and lease_expires_at < now()
      `;
      return {
        counts: Object.fromEntries(counts.map((row) => [row.status, row.count])),
        oldestQueuedSeconds: queue?.oldest_queued_seconds ?? null,
        staleLeases: leases?.stale_leases ?? 0,
      };
    },

    /** @param {string} runId */
    async retry(runId) {
      return sql.begin(async (tx) => {
        const [source] = await tx`
          select input, owner_id, max_attempts, released_at
          from agent_runtime.runs
          where id = ${runId} and status in ('failed', 'cancelled')
          for update
        `;
        if (!source) return null;
        if (source.released_at && JSON.stringify(source.input).includes(RELEASED_IMAGE_TEXT)) {
          throw Object.assign(new Error("The run's image data was released after it ended; the learner must send the image again"), { code: "input_released" });
        }
        const retryRunId = randomUUID();
        const input = { ...source.input, runId: retryRunId, threadId: retryRunId };
        await tx`
          insert into agent_runtime.runs (id, thread_id, owner_id, input, input_hash, max_attempts)
          values (${retryRunId}, ${retryRunId}, ${source.owner_id}, ${tx.json(input)}, ${inputHash(input)}, ${source.max_attempts})
        `;
        return retryRunId;
      });
    },

    /** Release what finished runs no longer need: their LangGraph
     * checkpoints (a run's checkpoint thread is its run id, and only that run
     * reads it) and the inline image data in their input (megabytes of base64;
     * the attachment stays in chat_attachments under its own retention). A
     * run whose image data was dropped is not retryable (`retry` refuses
     * it). Each finished run is released once (`released_at`); executors
     * release their own run as it ends, and the sweep catches the rest.
     * Returns the number of runs released.
     * @param {number} [maxRuns] @returns {Promise<number>} */
    async compactFinishedRuns(maxRuns = 200) {
      let released = 0;
      while (released < maxRuns) {
        const rows = await sql`
          select id from agent_runtime.runs
          where released_at is null and status in ('completed', 'failed', 'cancelled')
          order by completed_at asc nulls first
          limit ${Math.min(50, maxRuns - released)}
        `;
        if (rows.length === 0) break;
        await releaseRuns(rows.map((row) => row.id));
        released += rows.length;
      }
      return released;
    },

    /** Release one run as soon as it ended (no-op while it is still active).
     * @param {string} runId */
    async releaseFinishedRun(runId) {
      await releaseRuns([runId]);
    },

    /** @param {number} retentionDays */
    async prune(retentionDays) {
      // A stop only matters to runs whose request was in flight.
      await sql`delete from agent_runtime.thread_stops where requested_at < now() - interval '1 day'`;
      return sql.begin(async (tx) => {
        const doomed = await tx`
          delete from agent_runtime.runs
          where status in ('completed', 'failed', 'cancelled')
            and completed_at < now() - (${retentionDays} * interval '1 day')
          returning id
        `;
        // A run's checkpoint thread is its run id.
        const runIds = doomed.map((run) => run.id);
        if (runIds.length === 0) return 0;
        await tx`delete from agent_runtime.checkpoint_writes where thread_id = any(${runIds}::text[])`;
        await tx`delete from agent_runtime.checkpoint_blobs where thread_id = any(${runIds}::text[])`;
        await tx`delete from agent_runtime.checkpoints where thread_id = any(${runIds}::text[])`;
        return doomed.length;
      });
    },

  };
}
