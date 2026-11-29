# Primoria Agent

Self-hosted Node/AG-UI runtime for the Primoria AI Tutor. It invokes the open-source LangGraph/deepagents graph in `apps/agent/src/graph.mjs` directly and does not use the commercial LangGraph Agent Server.

## Local Development

From the repository root:

```bash
pnpm install
cp apps/web/.env.local apps/agent/.env
pnpm --filter @primoria/agent dev
```

The dev script loads `apps/agent/.env`, applies the `agent_runtime` migration,
and starts `src/server.mjs` with Node watch mode on `http://localhost:2024`.

The Next.js app uses `PrimoriaHttpAgent` to send AG-UI input to `POST /agent`. Runs, emitted events, leases, cancellation state, and LangGraph checkpoints are persisted in PostgreSQL's `agent_runtime` schema.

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

The agent needs the same model-provider settings as the web app:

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

`AGENT_RUN_POLL_MS` (250) and `AGENT_RUN_POLL_MAX_MS` (30000) set the base and maximum idle claim intervals in milliseconds. Empty claims double the delay with jitter and a successful claim resets it. An HTTP request that queues a run wakes the local worker immediately.

Provider credentials are server-owned; there is no client BYOK path. The
Agent uses `AI_MODEL_TUTOR` when set, otherwise its configured provider default
(`OPENAI_MODEL` or `ANTHROPIC_MODEL`). For DeepSeek, use
`AI_MODEL_TUTOR=deepseek-flash`; this keeps Tutor independent of the Web's
`deepseek-v4-pro` course-generation default. Web-only stage-1 utilities may use
`AI_MODEL_FAST`, while content-rich interactive configuration may use
`AI_MODEL_CONTENT`.

For local development, use the same Docker Compose database as the web app:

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
