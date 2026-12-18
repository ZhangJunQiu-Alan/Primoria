# Primoria Agent

The Primoria AI Tutor as a library: the open-source LangGraph/deepagents graph in
`apps/agent/src/graph.mjs` plus a durable run runtime. It does not use the
commercial LangGraph Agent Server, and it has no server of its own: the web app
runs it in-process through the package export `@primoria/agent/runtime/inline`
(`src/runtime/inline.mjs`).

## How a run works

1. `/api/copilotkit` (web) validates the AG-UI input and calls `startTutorRun`,
   which creates the run row in `agent_runtime.runs` (idempotent per run id and
   owner) already claimed by this instance, so no other executor ever sees it
   queued. A repeated request for an existing run only streams it: the run
   is executed by the request that created it or by the job executor.
2. `executeClaimedRun` (`src/runtime/runner.mjs`) streams the graph, maps its
   events to AG-UI, and appends them to `agent_runtime.events` under the run's
   lease (30 s, heartbeat every 10 s).
3. The browser stream (`streamTutorRunEvents`) reads the events back from the
   database. Stop (`cancelTutorRunsForClientThread`) is authoritative: it marks
   the run (no event can be appended after it, and the run ends `cancelled`
   whichever way it ends), aborts it at once when it runs on the same
   instance, and otherwise at the running instance's next heartbeat. It covers
   the runs whose request arrived before the stop (`runs.requested_at`), never
   a newer message on the thread, and it is recorded in
   `agent_runtime.thread_stops`: a run whose request was still being prepared
   is created already cancelled. Creating a run and stopping its thread take
   the same per-thread lock, so no executor can claim a stopped run.
4. A retryable failure before any output requeues the run; the web request
   runs it again after the backoff (`resumeTutorRun`), and otherwise the job
   executor picks it up (`claimNextTutorRun` / `executeTutorRun`). A run that
   already produced output fails explicitly instead of replaying side effects.
   Stale-run recovery decides each run under its row lock, so it never races
   an event being written; every executor write needs a live lease, so a
   stalled instance cannot finish a run recovery already owns.
5. A run that ends releases what it no longer needs: its LangGraph
   checkpoints (a run's checkpoint thread is its run id) and the inline image
   data in its input (`releaseFinishedRun`, then `released_at` is set; such a
   run can no longer be retried with `runs:admin retry`). The sweep releases
   any an instance missed (`compactFinishedRuns`), and the Supabase Cron tick
   asks for a sweep while one is left. Rows and events are deleted after
   `AGENT_RUN_RETENTION_DAYS` (default 30).
6. Reconnecting chats get the learner's saved conversation from the web app
   (`connect` replays it as one `MESSAGES_SNAPSHOT`; `snapshotMessages` drops
   rows the AG-UI schema rejects).

LangGraph checkpoints live in the same schema. `pnpm --filter @primoria/agent db:migrate`
(part of the root `pnpm db:bootstrap`) applies the `agent_runtime` migrations and
the checkpoint schema.

## Runtime Boundary

`apps/agent` owns Tutor orchestration, tool selection, durable Agent runs, and
streamed AG-UI events. Product state remains Web-owned: course creation, KG
positioning, interactive-component configs, onboarding, mastery, learner facts,
and background-job writes happen in `apps/web`.

The main tool groups are:

- `position_learning_goal` for the Web-owned course-creation flow.
- `open_interactive_component` for a catalog component. It returns only a
  stateless signal; the browser/Web generate and validate the config.
- `render_chat_quiz` for a temporary chat quiz.
- specialized structured renderers for charts, diagrams, simulations,
  algorithms, math, 3D, wave, graph, and molecule views.
- `plan_visualization` followed immediately by `widgetRenderer` or
  `stemRenderer` for off-catalog custom widgets.

The catalog-first visualization contract is documented in
[`../../docs/交互组件规范.md`](../../docs/交互组件规范.md).

## Required Environment

The tutor reads the same model-provider settings as the web app:

```bash
AI_PROVIDER=openai-compatible
OPENAI_BASE_URL=https://your-openai-compatible-endpoint/v1
OPENAI_API_KEY=your-key
OPENAI_MODEL=gpt-5.4
```

or:

```bash
AI_PROVIDER=anthropic-compatible
ANTHROPIC_BASE_URL=https://your-anthropic-compatible-endpoint
ANTHROPIC_API_KEY=your-key
ANTHROPIC_MODEL=your-model
```

`DATABASE_URL` is required. Agent-owned runtime tables and checkpoints use the isolated `agent_runtime` schema; bounded course-card reads still use App tables. Course creation remains Web-owned.

`AGENT_RUN_MAX_ATTEMPTS` (2) caps automatic retries of a run that has not produced output yet. `AGENT_DATABASE_POOL_MAX` sizes the runtime's own pools inside each web function (2 on Vercel).

Provider credentials are server-owned; there is no client BYOK path. The
tutor uses `AI_MODEL_TUTOR` when set, otherwise its configured provider default
(`OPENAI_MODEL` or `ANTHROPIC_MODEL`). For DeepSeek, use
`AI_MODEL_TUTOR=deepseek-flash`; this keeps Tutor independent of the Web's
`deepseek-v4-pro` course-generation default. Web-only stage-1 utilities may use
`AI_MODEL_FAST`, while content-rich interactive configuration may use
`AI_MODEL_CONTENT`.

The tests use the same local Docker Compose database as the web app:

```bash
docker compose up -d postgres
DATABASE_URL=postgresql://primoria_app:primoria_dev@127.0.0.1:5432/primoria
DATABASE_SSL=disable
```

## Verification

```bash
node --check apps/agent/src/graph.mjs
pnpm --filter @primoria/agent typecheck
pnpm --filter @primoria/agent test
pnpm --filter @primoria/agent test:runtime:db
```
