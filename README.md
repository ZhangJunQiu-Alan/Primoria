# Primoria

Primoria is an AI-native learning app for adaptive course generation,
course-aware tutoring, cross-disciplinary interactive learning, durable
learner memory, and evidence-backed personal progression.

Start from the [documentation map](docs/README.md). The long-horizon product
direction is documented in
[docs/long-horizon-learning-principles.md](docs/long-horizon-learning-principles.md),
while [docs/product-architecture.md](docs/product-architecture.md) separates the
active personal-learning architecture from future classroom and ecosystem ideas.

For a code-checked Chinese inventory of current features, entry points, limits,
and implementation evidence, see
[`docs/product/feature-inventory.md`](docs/product/feature-inventory.md)
(checked 2026-10-25). It covers Tutor, courses and editing, 49 interactive
components, private study-material folders and quizzes, material-grounded Q&A,
sharing, progression, statistics, and weekly reports. Implementation inventory
does not imply that external services or production deployment are verified.

## Product Focus

Primoria is built for long-term learning rather than one-shot content generation. A learner can describe a goal in natural language, have that goal positioned in a multidisciplinary knowledge graph, receive a grounded course path, work through generated lessons, answer concept-level quizzes, and produce learning evidence that can update mastery, trigger remediation, and feed learner memory.

The core loop is:

1. Position a learner goal against the knowledge graph.
2. Generate a course outline from topics, concepts, prerequisites, and default order.
3. Generate lessons lazily so the first lesson is available quickly and later lessons can adapt.
4. Render mixed learning blocks: explanation, analogy, image, interactive visual, quiz, code, transfer, and review-oriented formats.
5. Record learning events, quiz attempts, feedback, and lesson completion.
6. Update concept mastery and decide whether to continue, skim, or insert remediation.
7. Turn verified learning effort into private XP, daily quests, streaks, and achievements without confusing progression with mastery.
8. Distill durable learner facts for future tutoring and course planning.

Primoria is aimed at students and self-directed learners across all subjects.
Library knowledge graphs provide structured paths where coverage exists;
goal-scoped paths select only the concepts needed for a stated purpose, while
generated/hybrid graphs cover missing outcomes and out-of-library goals. A
keyword match never silently turns partial coverage into a full canonical
course. Interactive
components are likewise cross-disciplinary: STEM simulations sit alongside
timelines, source comparison, close reading, argument maps, language, music,
geography, policy, art, and experiment design.

The runtime topic-graph catalog contains 31 source-derived graphs, all
source-approved: the original 21 since July 2026 and the 10 China/Singapore
secondary and H2 graphs since the 2026-10-25 owner review. Registration is still
not approval. The exact graph list, counts, and review boundary live in
[`docs/knowledge-graph/catalog.md`](docs/knowledge-graph/catalog.md).

## Repository Layout

This is a pnpm monorepo:

- `apps/web` - Next.js app: UI, API routes, auth, DB access, course generation, workers, and CopilotKit integration.
- `apps/agent` - LangGraph/deepagents tutor runtime serving the `primoria_tutor` graph.
- `packages/contracts` - shared artifact, chat, and stream contracts.
- `packages/memory` - optional memory-provider package integration.
- `data/knowledge-graphs/source` - committed source-of-truth KG JSON files and sidecars.
- `data/knowledge-graphs/generated` - exported generated graph candidates awaiting review/promotion.
- `data/knowledge-graphs/governance` - source, license, stable-ID, review-policy, and decision records.
- `data/knowledge-graphs/curricula` - official framework translations plus reviewable mappings, gaps, and resolutions.
- `data/knowledge-graphs/pedagogy` - reviewable misconception, teaching-strategy, and assessment knowledge.
- `data/visualization-components` - versioned all-subject interactive-component catalog and JSON Schema.
- `docs` - current product, KG, UX, operations, and dated implementation evidence; `docs/README.md` defines status and precedence.

## Prerequisites

- Node.js 20+
- pnpm 10+ (`corepack enable` is recommended)
- A Docker-compatible runtime for local Postgres. Docker Desktop works, but on
  macOS the current local setup uses Docker CLI + Compose with Colima.
- An OpenAI-compatible or Anthropic-compatible model endpoint.

## Install

```bash
pnpm install
```

## Environment Variables

Create a local environment file for the web app:

```bash
cp apps/web/.env.example apps/web/.env.local
```

For local agent development, copy the relevant server-side values to the agent app:

```bash
cp apps/web/.env.local apps/agent/.env
```

### Model Provider

Configure one provider. OpenAI-compatible is the default.

```bash
AI_PROVIDER=openai-compatible
OPENAI_BASE_URL=https://your-openai-compatible-endpoint/v1
OPENAI_API_KEY=your-key
OPENAI_MODEL=gpt-5.4
# Optional fast tier for routing and utility calls.
AI_MODEL_FAST=your-fast-model
# Optional content-quality tier for source comparison and causal timelines.
# Falls back to OPENAI_MODEL, never AI_MODEL_FAST.
AI_MODEL_CONTENT=your-quality-model
# Optional independent Agent/Tutor model; falls back to the provider default.
AI_MODEL_TUTOR=your-tutor-model
```

For direct DeepSeek, the selected split is `OPENAI_MODEL=deepseek-v4-pro`
for quality-sensitive course content, `AI_MODEL_FAST=deepseek-flash` for Web
utilities/planning/fact extraction, and `AI_MODEL_TUTOR=deepseek-flash` for the Agent. Use
`deepseek-flash` rather than the legacy `deepseek-v4-flash` alias. DeepSeek
utility calls explicitly disable thinking to preserve their short output
budget; other Web fast-tier calls use low thinking effort. Structured course
Block Writer calls and the Agent Tutor also disable thinking for DeepSeek.
Credentials stay server-side.

```bash
AI_PROVIDER=anthropic-compatible
ANTHROPIC_BASE_URL=https://your-anthropic-compatible-endpoint
ANTHROPIC_API_KEY=your-key
ANTHROPIC_MODEL=your-model
```

### Database, Auth, and Knowledge Graph

Primoria persistence is Postgres-first. Courses, lessons, auth/session data, chat history, lesson jobs, learning events, concept mastery, learner facts, personal progression, achievements, and media assets are stored in Postgres.

The selected shared database is Supabase PostgreSQL. See
[`docs/supabase-deployment.md`](docs/supabase-deployment.md) for connection,
role, TLS and deployment instructions. With the private `.env.supabase` file,
root `pnpm dev`, `pnpm start` and database commands select that database.
Explicit environment connections still override this for isolated tests.

Offline local development can use the Docker Compose database in this repository.
It runs `pgvector/pgvector:pg16`, creates the `primoria` database, creates the
`primoria_app` user, and binds Postgres to `127.0.0.1:5432`. `pnpm db:bootstrap`
enables the `vector` extension and installs all schemas.

```bash
DATABASE_URL="postgresql://primoria_app:primoria_dev@127.0.0.1:5432/primoria"
DATABASE_SSL=disable
```

Start the local database before running app processes:

```bash
# If using Colima instead of Docker Desktop:
# brew install docker docker-compose colima
colima start

docker compose up -d postgres
```

The local `primoria_dev` password is only for the Docker development database.
Data is stored in the named Docker volume `primoria-postgres-data`.

The old private Tencent Cloud tunnel is no longer the default local path. Use it
only when intentionally targeting that remote database:

```bash
DATABASE_URL="postgresql://primoria_app:[db-password]@127.0.0.1:15432/primoria"
DATABASE_SSL=false
ssh -N -L 15432:127.0.0.1:5432 ubuntu@<server>
```

Server deployments on the same Tencent Cloud host should use `127.0.0.1:5432`
directly instead of opening port 5432 to the public internet.
For a remote direct connection to a managed Postgres service that requires SSL,
set `DATABASE_SSL=require`.

Check the connection and bootstrap all database schemas. This is the only
schema initialization command for local Docker and production deployments:

```bash
pnpm --filter @primoria/web db:check
pnpm db:bootstrap
```

`db:bootstrap` applies the versioned KG/pgvector schema, Drizzle
App/Auth/Course migrations, and the isolated `agent_runtime` schema. It is safe
to repeat and never calls an external model provider. Each schema keeps its own
owner and migration history.

Knowledge-graph source data and embeddings are initialized separately. For a
new environment, import every graph, cross-subject edge, and embedding with:

```bash
pnpm db:initialize:kg
```

This command currently imports all 31 source graphs, all of which are
source-approved. It does not check review status itself, so a future
`needs_review` graph would also be imported; runtime availability never promotes
governance status.

Individual maintenance commands remain available when updating one graph:

```bash
pnpm --filter @primoria/web db:seed:kg <graph-id>
pnpm --filter @primoria/web db:seed:kg-cross
pnpm --filter @primoria/web db:seed:kg-embeddings <graph-id>
```

KG embeddings default to the OpenAI-compatible `/embeddings` API:

```bash
KG_EMBEDDING_PROVIDER=openai-compatible
KG_EMBEDDING_BASE_URL=https://api.openai.com/v1
KG_EMBEDDING_API_KEY=your-embedding-key
OPENAI_EMBEDDING_MODEL=text-embedding-3-small
KG_EMBEDDING_MODEL_VERSION=openai:text-embedding-3-small:1536
```

When `KG_EMBEDDING_BASE_URL` and `KG_EMBEDDING_API_KEY` are unset, the
OpenAI-compatible embedding path falls back to `OPENAI_BASE_URL` and
`OPENAI_API_KEY`. Only use that fallback when the chat endpoint also implements
`POST /embeddings`; DeepSeek's chat endpoint does not serve the configured
OpenAI embedding model.

MiniMax native embeddings are also supported. Use this only with a MiniMax Open
Platform key; legacy MiniMax embedding endpoints usually require `GroupId`.

```bash
KG_EMBEDDING_PROVIDER=minimax
MINIMAX_API_KEY=your-minimax-key
MINIMAX_GROUP_ID=your-minimax-group-id
MINIMAX_EMBEDDING_BASE_URL=https://api.minimax.chat/v1
MINIMAX_EMBEDDING_MODEL=embo-01
KG_EMBEDDING_MODEL_VERSION=minimax:embo-01:1536
```

`GET /api/health` reports database connectivity, KG table presence, and whether
embeddings are seeded for the current model version. KG infrastructure failures
(missing KG tables, unreachable database, unavailable embedding provider) surface as safe API errors and never
reroute learner goals into generated `gen_*` graphs. For local development
against a database without KG tables, set:

```bash
# Local/dev only. Lets a missing-KG-schema error degrade into the freeform
# out-of-library path instead of failing. Never enable in production.
PRIMORIA_ALLOW_KG_INFRA_FALLBACK=1
```

Cold-start learning-goal routing anchors only to source-approved graphs by
default; `needs_review` graphs stay registered and directly resolvable, so
existing courses keep working. Every current runtime graph is approved, so the
gate excludes nothing today; it guards against a future `needs_review` graph.
To route to every registered graph instead:

```bash
# Opt out of the approved-only cold-start routing gate (on by default).
PRIMORIA_REQUIRE_APPROVED_KG=0
```

See
[`docs/knowledge-graph/catalog.md`](docs/knowledge-graph/catalog.md).

The email/password session system stores `users`, `identities`, and `sessions`
in Postgres once `DATABASE_URL` is set. Supabase client keys are no longer part
of the Primoria runtime path.

Auth endpoints are rate-limited before password hashing/verification. Defaults:
`AUTH_RATE_LIMIT_IP_MAX=5`, `AUTH_RATE_LIMIT_ACCOUNT_MAX=5`, and
`AUTH_RATE_LIMIT_WINDOW_SECONDS=60`. Proxy IP headers such as
`cf-connecting-ip`, `x-real-ip`, `x-forwarded-for`, and `forwarded` are ignored
unless one exact header is selected with `AUTH_RATE_LIMIT_CLIENT_IP_HEADER`.
Only configure a header that your edge layer overwrites after removing any
client-supplied value. When it is unset or the trusted header has no valid IP,
the app skips the IP bucket and still enforces the per-account bucket.

Password reset uses Tencent Cloud SES through the `SendEmail` API and an
approved email template. The app generates a one-time reset token, stores only
its hash in `otp_codes`, and sends a reset URL through SES. Configure:

```bash
APP_BASE_URL=https://your-primoria-domain.com
EMAIL_PROVIDER=tencent-ses
TENCENT_SES_SECRET_ID=your-secret-id
TENCENT_SES_SECRET_KEY=your-secret-key
TENCENT_SES_REGION=ap-guangzhou
TENCENT_SES_ENDPOINT=ses.tencentcloudapi.com
TENCENT_SES_FROM_EMAIL="Primoria <noreply@your-domain.com>"
TENCENT_SES_PASSWORD_RESET_TEMPLATE_ID=123456
TENCENT_SES_PASSWORD_RESET_SUBJECT="Reset your Primoria password"
PASSWORD_RESET_EXPIRES_MINUTES=30
```

The SES template should expose at least one reset-link variable. Primoria sends
both camelCase and snake_case names so the approved template can use whichever
style Tencent Cloud accepts for the template:
`resetUrl`/`reset_url`, `expiresMinutes`/`expires_minutes`, and
`productName`/`product_name`.

Business setup still required in the Tencent Cloud console:

1. Activate SES for the account that will own production mail.
2. Add and verify a sender domain.
3. Create a sender address such as `noreply@your-domain.com`.
4. Create and wait for approval of the password-reset email template.
5. Create a least-privilege API key that can call SES `SendEmail` and place it
   only in the deployment environment, not in git.

### AI Tutor Agent

The web app talks to Primoria's self-hosted AG-UI Agent runtime through CopilotKit:

```bash
PRIMORIA_AGENT_URL=http://localhost:2024
# Required in production on both Web and Agent; local development has a shared fallback.
PRIMORIA_AGENT_INTERNAL_SECRET=<long-random-secret>
```

If unset, the web route defaults to `http://localhost:2024`. The service uses
the open-source LangGraph library directly; it does not use LangGraph Agent
Server, LangSmith Deployment, Redis, or a LangGraph production license.

Provider credentials are server-owned. Primoria does not support BYOK; clients
cannot choose a provider, base URL, or API key. UI/content-language and learning
preferences are product settings, not provider credentials.

### Optional Capabilities

Image blocks use Gemini image generation when configured:

```bash
GEMINI_API_KEY=your-key
GEMINI_IMAGE_MODEL=gemini-3.1-flash-lite-image
```

If `GEMINI_IMAGE_MODEL` is unset, Primoria uses `gemini-3.1-flash-lite-image` by default. Override it only when you want a different quality/cost tradeoff; output capability limits should be checked against Google's current model documentation.

The same key draws a line-art cover for each new course, once per learning scope (courses on the same scope share it; material courses keep the built-in line-art cover). Set `PRIMORIA_DISABLE_COURSE_COVERS=1` to skip the call.

The authenticated internal visualization report aggregates catalog misses and
per-component render reliability at `/internal/visualization-analytics`. It is
open to authenticated users in development. Production fails closed unless both
variables are configured:

```bash
PRIMORIA_ENABLE_INTERNAL_ANALYTICS=1
PRIMORIA_INTERNAL_EMAILS=operator@example.com
```

## Run Locally

### Full Local Stack

The root dev script runs every `dev:*` script in parallel: web app, Primoria Agent runtime, lesson-generation worker, learning-progress worker, and extractor worker.

```bash
docker compose up -d postgres
pnpm dev
```

Expected services:

- Web app: `http://localhost:3000`
- Primoria Agent runtime: `http://localhost:2024`
- Background workers: run in the terminal process and require `DATABASE_URL`.

Route entry points: `/welcome` is the public landing page; `/` is the signed-in
app home and redirects signed-out visitors through `/login`. Signing out
returns to `/welcome`.

### Individual Processes

```bash
# Web app only. AI Tutor still needs PRIMORIA_AGENT_URL to point at a running agent.
pnpm --filter @primoria/web dev

# Primoria Agent runtime only. Applies its runtime migration before starting.
pnpm --filter @primoria/agent dev

# Background workers.
pnpm --filter @primoria/web worker:lesson-generation
pnpm --filter @primoria/web worker:learning-progress
pnpm --filter @primoria/web worker:extractor
```

## Common Commands

```bash
# Type-check the web app
pnpm --filter @primoria/web typecheck

# Lint the web app
pnpm lint

# Build the web app
pnpm build

# Bundle size report (webpack build; reports land in apps/web/.next/analyze/)
ANALYZE=true pnpm --filter @primoria/web exec next build --webpack

# Generate migrations after schema changes
pnpm --filter @primoria/web db:generate

# Verify database connectivity
pnpm --filter @primoria/web db:check

# Apply all KG and App/Auth/Course schema migrations
pnpm db:bootstrap

# Validate the all-subject interactive-component catalog
pnpm catalog:validate

# Validate the fixed routing fixture without calling a model
pnpm --filter @primoria/web test:interactive-routing

# Run the same routing fixture against the configured real model
pnpm --filter @primoria/web eval:interactive-routing

# Validate the permanent learning-goal routing corpus and course-scope goldens
pnpm test:learning-goal-routing

# Run selected learning-goal cases against the configured real model
pnpm eval:learning-goal-routing --case=<case-id>

# Validate the Stage 0 Tutor answer-quality fixture without model calls
pnpm eval:tutor:validate

# Verify the 60-case Chinese TutorBench and its human-review document are in sync
pnpm eval:tutor:zh:check

# Explicitly opt in to the configured real-model Tutor baseline
PRIMORIA_TUTOR_BENCH_LIVE=1 pnpm eval:tutor -- --live
```

The permanent fixture contains 1,726 bilingual cases (floor 1,718) across all
31 runtime graphs. Its generator requires bilingual labels plus English and Chinese manual
boundary coverage for each of the 10 China/Singapore graphs, and this validation
command passes without calling a model.

## Tests and Verification

Unit tests run under Vitest:

```bash
# All unit tests
pnpm test

# Watch mode
pnpm --filter @primoria/web test:watch
```

Legacy self-executing `tests/*.unit.ts` scripts are executed through the `tests/legacy-units.spec.ts` bridge; write new tests as native vitest `tests/*.spec.ts` files.

Database-backed and E2E suites remain separate from `pnpm test`, but CI runs them in dedicated jobs:

```bash
# All DB-backed suites. TEST_DATABASE_URL must be an isolated database
# whose name contains "test" and must differ from DATABASE_URL.
pnpm test:db

# Browser E2E suites start their own isolated Next dev servers.
pnpm test:learning-path:e2e
pnpm test:onboarding:e2e
pnpm test:tutor-runtime:e2e
pnpm test:course-share:e2e
pnpm test:widget:e2e

# Full deterministic regression gate (fast + build/budgets + isolated DB/browser)
pnpm test:regression

# Nightly/release topology gate; requires a working Docker daemon.
pnpm test:regression:compose

# Agent package and offline real-graph checks
node --check apps/agent/src/graph.mjs
pnpm --filter @primoria/agent typecheck
pnpm test:agent
pnpm test:agent:integration

# Agent run-store, owner isolation, retention, and real HTTP/SSE integration (isolated TEST_DATABASE_URL)
pnpm --filter @primoria/agent test:runtime:db

# Production dependency audit; fails on high/critical advisories
pnpm audit:prod

# Production route bundle budgets (run after build)
pnpm --filter @primoria/web build
pnpm --filter @primoria/web bundle:check
```

The learning-path smoke requires `CI_LEARNING_SMOKE=1` and a test `DATABASE_URL`; seed it first with `pnpm --filter @primoria/web exec tsx scripts/seed-ci-learning-smoke.ts`. It exercises real sign-in, course rendering, quiz grading, lesson completion, and progress/extractor job persistence without calling an external model. The onboarding smoke uses an isolated account, explicit KG anchor, real lesson-generation worker, and local scripted Planner/Writer model to verify the path through a readable generated first lesson.

For routine feature completion, prefer `pnpm test:regression`: it manages isolated
database clones, seeds, and all five browser scenarios. Approved scope, local
prerequisites, verification records, and external release blockers are in
[`docs/integration-regression-testing.md`](docs/integration-regression-testing.md).

## Deployment (Single Server)

For the selected Supabase database, use `docker-compose.supabase.yml` and
[`docs/supabase-deployment.md`](docs/supabase-deployment.md). The instructions
below describe the self-hosted PostgreSQL alternative.

Deployment credentials, preflight gates, privilege verification, rollback, and
the deferred commit/push handoff are tracked in
[`docs/deployment-preflight.md`](docs/deployment-preflight.md).

Production runs the whole stack on one server (e.g. a Tencent Cloud CVM) with Docker Compose. `docker-compose.prod.yml` defines Postgres, App/KG and Agent-runtime migration jobs, the web app, the self-hosted Agent runtime, three background workers, and Caddy.

Production database privileges are split: one-shot schema jobs use
`primoria_migrator`; Web, Agent, and Workers use the non-owner
`primoria_runtime` role with table DML only. The grant job runs after both
migration owners and also upgrades existing volumes. Set distinct
`POSTGRES_MIGRATOR_PASSWORD` and `POSTGRES_RUNTIME_PASSWORD` values. Long-lived
app containers run as a non-root user with a read-only root filesystem, all
Linux capabilities dropped, and only service-specific environment variables.

Port boundaries: only Caddy (80/443) is reachable from outside. The web app (3000), the token- and owner-authenticated Agent (2024, still never publish it), the workers, and Postgres stay on the internal compose network; Postgres additionally binds `127.0.0.1:5432` for server-side administration.

### First Deploy

Server prerequisites: Docker Engine with the Compose plugin, and at least 4 GB RAM — the Next.js image build needs it (on a 2 GB machine, add swap first).

```bash
git clone <repo-url> /srv/primoria && cd /srv/primoria
cp .env.production.example .env   # fill in every replace-* value
docker compose -f docker-compose.prod.yml up -d --build

# First deploy only: seed every knowledge graph, cross-graph edge, and embedding.
docker compose -f docker-compose.prod.yml run --rm migrate \
  pnpm --filter @primoria/web db:initialize:kg
```

`db:initialize:kg` includes all 31 current source graphs, all source-approved
since 2026-10-25. The command itself does not enforce review status.

Startup order is enforced by the compose file: postgres (healthcheck) →
`migrate` (App/KG) → `agent-migrate` (`agent_runtime` tables plus LangGraph
checkpoint schema) → healthy Agent → Web. Schema setup belongs to the one-shot
migration service; the long-running Agent only opens the persisted checkpointer.
KG data and embedding imports remain separate
because an external model outage must not block a normal application release.

HTTPS: leave `PRIMORIA_DOMAIN` empty to serve plain HTTP on `:80` while testing against a bare IP. Once a DNS A record points your domain at the server, set `PRIMORIA_DOMAIN` (and matching `APP_BASE_URL`/`NEXT_PUBLIC_APP_URL`), open ports 80+443 in the security group, and rerun `up -d --build` — Caddy provisions and renews certificates automatically.

Provider note for mainland-China servers: direct DeepSeek/MiniMax endpoints work there (it is campus/office DNS that blocks them), while OpenRouter is unreliable from the mainland. `.env.production.example` defaults to direct endpoints — the opposite of a campus-network dev setup.

### Updating

```bash
cd /srv/primoria
git pull
docker compose -f docker-compose.prod.yml up -d --build
```

This rebuilds the images, reruns migrations, and restarts only the services whose image or config changed. `NEXT_PUBLIC_*` values are baked into the web bundle at build time, so changing them also requires this rebuild.

### Day-2 Operations

```bash
# Status / logs / restart one service
docker compose -f docker-compose.prod.yml ps
docker compose -f docker-compose.prod.yml logs -f --tail=200 web agent
docker compose -f docker-compose.prod.yml restart worker-extractor

# Requeue failed background jobs (all queues, one queue, or one job)
docker compose -f docker-compose.prod.yml run --rm migrate \
  pnpm --filter @primoria/web jobs:requeue-failed

# Inspect and operate durable Agent runs
pnpm agent:runs:status
pnpm agent:runs:inspect <runId>
pnpm agent:runs:cancel <runId>
# Creates a new run ID and preserves the original run's events for audit.
pnpm agent:runs:retry <runId>
pnpm agent:runs:recover
pnpm agent:runs:prune [retentionDays]
```

### Monitoring and Alerts

`GET /api/health` and `/api/health/ready` report database/KG state, job-queue backlog, and worker heartbeat ages. A healthy DB and queue snapshot is cached in-process for 30 seconds. Unhealthy snapshots are cached for 5 seconds. A job waiting longer than `PRIMORIA_HEALTH_QUEUE_STALL_SECONDS` (default 600) or a worker heartbeat older than `PRIMORIA_HEALTH_WORKER_STALE_SECONDS` (default 30) makes the probe return 503. Each worker process writes one batched DB heartbeat about every 10 seconds and refreshes its readiness file after a successful write. Docker considers the file stale after 30 seconds.

The internal Agent service exposes `/health/live` and `/health/ready`. Agent readiness caches a successful DB probe for 60 seconds and an unsuccessful probe for 5 seconds. Docker Compose gates Web startup on Agent readiness. Port 2024 must remain private to the Compose network.

Idle claim loops double their delay with jitter and reset after any successful claim. `WORKER_IDLE_POLL_MS` and `WORKER_IDLE_POLL_MAX_MS` default to 2500 and 30000. `AGENT_RUN_POLL_MS` and `AGENT_RUN_POLL_MAX_MS` default to 250 and 30000. Settings take positive integer milliseconds and the maximum is raised to the base if necessary. A Web job arriving during a capped sleep can wait up to the configured maximum for the next idle slot. Local HTTP enqueues wake the Agent immediately. Exhausted-lease sweeps run at startup and then every 60 seconds independently of claims.

The App and Agent run-store postgres.js pools recycle connections on a randomized 2–4 hour lifetime by default. Explicit `max_lifetime` URL or `PGMAX_LIFETIME` settings take precedence.

Point an uptime probe (Tencent Cloud 云监控 site monitoring, or any external uptime service) at `https://<domain>/api/health` every minute and alert when the response body stops containing `"status":"ok"` — that single check catches DB outages, missing schema, and dead workers.

### Backups

`scripts/pg-backup.sh` creates a PostgreSQL custom-format dump in `/var/backups/primoria` (override with `PRIMORIA_BACKUP_DIR`) and prunes dumps older than 14 days. Schedule it daily:

```bash
sudo install -d -o "$USER" -g "$(id -gn)" -m 700 /var/backups/primoria
crontab -e
# 30 4 * * * /srv/primoria/scripts/pg-backup.sh >> /var/log/primoria-backup.log 2>&1
```

Backups are written through a temporary file and atomically renamed only after
`pg_dump` succeeds, then checksummed and uploaded with server-side encryption to
the configured private Tencent COS bucket. A backup is successful only after
the remote checksum round-trip succeeds. Files are owner-readable only. Run
`scripts/pg-restore-drill.sh` weekly to restore the latest remote dump into an
isolated disposable database and verify critical tables. Initial objectives are
RPO 24 hours and RTO 4 hours; PITR requires a later WAL-archival design.

## CI

`.github/workflows/ci.yml` runs four independent gates on every push/PR to `main`:

- `fast-checks`: Web typecheck/lint/unit, KG source validation, Drizzle migration drift, and Agent syntax/type/unit/offline graph integration.
- `bundle-budget`: production build plus raw/gzip first-load JS budgets from `apps/web/bundle-budgets.json`.
- `database-integration`: `pgvector/pg16`, two consecutive `db:bootstrap` runs, all seven Web DB tests, and Agent run-store/HTTP tests.
- `browser-integration`: an isolated `pgvector/pg16` database, deterministic login-to-course-completion smoke, and Widget renderer E2E.

## Architecture

### Active Tutor Path

There is one active main tutor runtime path:

Browser CopilotKit UI -> `apps/web/src/app/api/copilotkit/route.ts` -> `PrimoriaHttpAgent` -> internal AG-UI `POST /agent` -> `apps/agent/src/graph.mjs`.

The route normalizes Copilot attachments, injects hidden course-detail context when the learner is inside a course, and adds learner profile/fact context for tutor dialogue.

The legacy `POST /api/tutor/chat` stack is no longer an active runtime path. Do not add new main-tutor behavior there.

### State Ownership

The web app owns user state, course creation, learning events, mastery updates,
personal progression, background jobs, and database writes. The tutor agent owns
tool orchestration and structured interaction. In the main course-creation path,
the agent expresses intent through `request_course_intake` (legacy
`position_learning_goal` shares its Web gate); the browser/web side confirms
background with three option questions when needed, performs KG positioning,
creates the course, persists records, and enqueues
generation jobs.

Learning-goal routing distinguishes full-graph, topic/concept closure,
goal-scoped, hybrid/generated, clarification, and fallback outcomes. A
goal-scoped route carries multiple terminal `targetConceptIds`; the outline adds
their hard prerequisites instead of teaching the remainder of the source KG.
Approved cross-subject edges provide deterministic scope when available, while
partial single-graph coverage fails closed into generated/hybrid creation.

Curriculum system is a hard routing constraint for overlapping school subjects.
An explicitly named system in the goal wins, followed by the onboarding's
confirmed structured curriculum, then an explicit curriculum or
study-jurisdiction Fact. UI language, timezone, and IP location are never
curriculum evidence. Region may narrow the onboarding's uncommitted UI
suggestions only: one candidate is displayed directly, while multiple
candidates require an inline learner choice. Nothing becomes a curriculum fact
until Continue. A clarifying first-time goal is then re-positioned before the
first course is built.

Courses persist a `scope_key` and active-course reuse is unique by owner plus
exact scope, not merely owner plus graph. Canonical and goal-specific courses
from the same KG can therefore coexist. The complete policy and its permanent
1,718-case regression contract are documented in
[`docs/knowledge-graph/learning-goal-routing.md`](docs/knowledge-graph/learning-goal-routing.md).
The fixture covers all 31 runtime-registered graphs; source approval remains a
separate governance state.

The agent may read persisted course data for bounded tool behavior such as restoring a course card, but new state-changing behavior should be implemented through web-owned APIs, workers, or repositories rather than direct agent-side database mutation.

### Agent Tooling and Artifacts

The active tutor graph is composed in `apps/agent/src/graph.mjs` from focused
modules — `prompts.mjs`, `model.mjs`, `middleware.mjs`, `widget-html.mjs`, and
`tools/{course,interactive,quiz,renderers,visualization}.mjs`. It uses deepagents
with a focused tool surface:

- `request_course_intake` - prepares a learning goal through Web's durable background gate before course creation; `position_learning_goal` remains a compatibility entry using the same gate.
- `get_course_card` - restores a course card from persisted course data.
- `render_chat_quiz` - creates a temporary quiz inside chat without creating a course block or changing mastery.
- `open_interactive_component` - opens or patches one of 49 schema-validated,
  pre-engineered React teaching components. This catalog path outranks generic
  renderers when a component fits.
- `plan_visualization` + `widgetRenderer` - custom interactive HTML widget flow.
- `stemRenderer` - constrained STEM simulations using the subject runtime API.
- `render_chart`, `render_diagram`, `render_physics_scene`, `render_3d_scene`, `render_algorithm`, `render_math_explorer`, `render_wave`, `render_graph`, and `render_molecule` - specialized structured renderers.

`TutorArtifact` types are defined in `packages/contracts/src/artifacts` and re-exported through `apps/web/src/lib/ai/types.ts`. `ToolCard` routes artifacts to renderers in `apps/web/src/components/generative-ui/tool-card.tsx`.

`open_interactive_component` is deliberately a frontend-tool signal rather than
a persisted `TutorArtifact`: the browser card calls the authenticated Web API,
generates a full config or minimal patch, validates it with the component Zod
schema, and renders the registered React component. The Agent never owns or
persists the config.

Adding a new artifact type usually requires:

1. Add the shared type and Zod schema in `packages/contracts/src/artifacts` (runtime schemas live in `schemas.mjs` + hand-written `schemas.d.mts`, shared by the agent and the web hook — never `z.any()`).
2. Add a renderer or branch in `ToolCard`.
3. Add or update the agent tool in the matching `apps/agent/src/tools/*.mjs` module.

### Widget Rendering

Primoria has two complementary visualization paths:

1. **Catalog component:** the main Tutor chooses
   `open_interactive_component`; Web performs config generation/patching and
   renders a pre-engineered React component. The catalog, Web registry, widget
   map, and shared Agent routing prior are guarded by sync tests.
   The current registry has 49 components. Above 40 entries the Tutor reads a
   discipline directory and retrieves bounded candidates through the read-only
   `search_interactive_components` tool. Course planners receive candidate
   capabilities before choosing a mechanism; saved VisualBlocks use the same
   versioned components as chat. Stored configs (chat instances, course
   blocks, share snapshots) are upgraded on read through each component's
   `migrations` chain; a block that cannot be upgraded shows a notice instead
   of failing its lesson, and publication drops it rather than copying an
   unvalidated config.
2. **Off-catalog fallback:** specialized structured renderers handle known chart,
   diagram, physics, algorithm, math, wave, graph, molecule, and 3D shapes;
   `plan_visualization` + `widgetRenderer` handles the remaining custom HTML
   widget cases in a sandboxed iframe.

HTML widgets execute inside a sandboxed iframe. `apps/web/src/components/generative-ui/widget-renderer.tsx` assembles a standalone document around the fragment, theme CSS, SVG/form helpers, a `window.sendPrompt` bridge, and validated dependencies. Content is delivered only after the iframe shell sends its authenticated ready handshake; an initial blank-document load is insufficient. If the handshake does not arrive within 12 seconds the card shows a retry that rebuilds the shell on a fresh channel.

Widget HTML must be a fragment: no `<!doctype>`, no `<html>`, `<head>`, or `<body>` wrapper, and no `100vh` app-shell layouts.

External widget dependencies are allowlisted in a single source: `packages/contracts/src/artifacts/widget-dependencies.mjs`. The agent tool, the web normalizer (`apps/web/src/lib/ai/widget-dependencies.ts`), and the iframe bootstrap all import it; `apps/web/tests/widget-dependencies-sync.spec.ts` fails if a copy is reintroduced.

### Course Generation and Learning Progress

Course creation starts with `request_course_intake`. Web checks explicit relevant background and presents exactly three option questions when it is insufficient. `POST /api/learning/course` requires completed owner-scoped preparation before it creates/reuses an outline or enqueues a lesson. Confirmed answers refine scope and teaching depth without granting mastery. See [Tutor course preparation](docs/product/course-preparation.md).

Lessons are made of blocks rather than one long article. Core generated block types include:

- `text` - explanation, hook, roadmap, summary, and examples.
- `analogy` - mapping a difficult concept to a familiar structure.
- `image` - static cognitive anchor generated from an image brief.
- `visual` - a versioned trusted component when supported, otherwise a specialized renderer or sandboxed widget.
- `quiz` - concept checks that can create learning evidence.
- `code` - runnable or editable code examples for programming and computational topics.
- `transfer` - integrated application that connects concepts or domains.

Additional course block renderers include `mind_map`, `slide`, and `worksheet`.

The course lesson surface is a focused reader, not a long course-detail feed.
`/course/[id]` resolves the active lesson in the client, renders one
`CourseBlock` at a time, and shows step progress as current block / total lesson
blocks. Text, analogy, transfer, image, visual, code, slide, mind-map, quiz, and
worksheet blocks all stay behind `BlockRenderer`; the reader only owns navigation
and layout. Ordinary content steps advance with Continue / Done, while quiz and
worksheet steps keep Check semantics by delegating to the existing practice
controls. Done returns to `/course/[id]/outline`; lesson completion still comes
from quiz/evidence paths.

The lesson reader has its own top bar and returns to the outline with X. It no
longer embeds the upcoming outline below the current lesson. Course Tutor remains
available as a right-side AI rail: collapsed by default, expandable in place,
and scoped to the current course, lesson, visible blocks, selected block, and
selected text.

Lesson materialization is recoverable and worker-driven:

- `worker:lesson-generation` writes planned lesson content.
- `worker:learning-progress` updates concept mastery and produces next-step recommendations after lesson completion.
- `worker:extractor` prioritizes onboarding/Settings fact-intake jobs, then distills durable learner facts from learning events.

Cold start is also persistent. Onboarding captures a learning goal, required
education stage and curriculum, a skippable free-text introduction, and Tutor
style. Stage plus region may prefill only a single unambiguous curriculum; an
ambiguous set stays unselected. Continue persists the confirmed structured
context, while any introduction is durably queued and processed after the
learner advances. The Extractor writes supported facts and derives
`knowledgeBackground` only from an explicit education-stage statement.
First-course preparation waits for goal positioning and a terminal intake state,
but the pending intake never blocks entry to the workspace. Later lesson
completion queues both mastery/diagnosis work and an idempotent Extractor job;
Settings can queue the same direct-write intake and still lets the learner edit
or dismiss every active fact.

Course sharing keeps stable series metadata in `course_share_links` and
immutable, sanitized snapshots plus capability tokens in
`course_share_versions`. Public links never read live course rows; publishing a
refresh atomically revokes the prior token and inserts a new version. Existing
imports stay independent, and imports are idempotent per learner and share
series.

The main persistence tables include `courses`, `lessons`, `course_share_links`,
`course_share_versions`, `lesson_generation_jobs`,
`lesson_generation_checkpoints`, `learning_events`,
`learning_progress_jobs`, `user_concept_mastery`, `learner_profiles`,
`learner_facts`, `extractor_jobs`, `profile_fact_intake_jobs`,
`player_progress`, `xp_awards`, `daily_quest_completions`, and
`achievement_unlocks`.

### Personal Progression and Guild Profile

`/profile` is the only full RPG surface. It combines a private guild rank and XP
star chart, the active course quest map, three daily quests, and a ten-badge
achievement wall. Quiz and course surfaces show only transient server-confirmed
reward notices; `/stats` and `/weekly-report` keep numeric XP summaries.

XP is an effort/completion signal. Concept mastery is a separate competence
signal and requires at least three concept questions with 80% accuracy before a
concept can become `mastered`. The XP ledger is append-only and deduplicated by
server-owned keys. Existing accounts start this system at zero XP: events before
`player_progress.started_at` are never replayed into levels, quests, streaks, or
achievements. Daily boundaries use the learner's browser-synchronized IANA
timezone, falling back to UTC.

This release is solo and private. It does not include group quests, public
leaderboards, Teach-Back bosses, matching games, or other new minigames.

### Model Provider

`apps/web/src/lib/ai/deepagent/model.ts` and `apps/agent/src/model.mjs` resolve provider settings from environment variables. Supported providers are:

- `openai-compatible`
- `anthropic-compatible`

Provider credentials come only from server-side environment variables. The app does not support BYOK — clients cannot supply their own provider, base URL, or API key.

## Roadmap

The current implementation covers the main personal learning loop: goal
positioning, course creation, lazy lesson generation, interactive lesson blocks,
quizzes, learning events, concept mastery, learner facts, private guild
progression, chat history, and account/session foundations.

Near-term priorities:

- Review the high root-concept counts in the 10 China/Singapore graphs and
  either add justified prerequisite coverage or explicitly accept the entry
  points without weakening the 1,718-case routing contract.
- Stabilize remediation after lesson quizzes, including learner choice, navigation, resume behavior, and cross-graph prerequisites.
- Improve learner-memory extraction quality, evidence review, correction, and decay without confusing facts with concept mastery.
- Observe private XP pace and daily-quest completion quality before changing the
  fixed launch economy; keep progression separate from mastery and social scope.
- Keep lesson generation close to the intended micro-learning recipe with balanced text, image, visual, quiz, code, analogy, and transfer blocks.
- Continue hardening the course reader and Course Tutor baseline: current lesson
  context, visible block scope, selected block/text context, revision tools, and
  collapsed AI rail behavior.
- Accumulate real `visualization.render` traffic, use the internal analytics page
  to prioritize catalog expansion, and keep the fixed routing fixture green.
- Deepen high-value humanities interactions before adding many shallow components.

Longer-term roadmap:

- P0 personal learning loop: goal positioning, course creation, evaluation, remediation, and memory distillation.
- P1 classroom: teacher, student, assignment, and class-learning analytics.
- P2 collective intelligence: shared courses, feedback ranking, and system-level learning from aggregated outcomes.

The former collaborative workspace-agent line (workspace rooms, agent profiles, approvals, skills, DeepAgent runtime) was removed in July 2026 to focus on the personal learning loop; see git history if it needs to be revived.

## Local Data Import

Local JSON files are not a runtime persistence fallback. `.primoria-courses.json` is only supported as an old-data import source:

```bash
pnpm --filter @primoria/web import:local-data you@example.com
```

Create the account in the app before running the import command.

## Key Constraints

- `apps/agent` is plain ESM (`.mjs`). Do not import from `apps/web`.
- Course/user state mutations and DB writes belong in `apps/web` server-side code, scripts, or workers. Client components must never access the DB directly. Agent-side DB access should stay bounded to explicit read-only tool needs unless a new architecture decision says otherwise.
- Main tutor course creation goes through `request_course_intake` and the Web background gate, then the KG/course flow. The legacy `position_learning_goal` entry cannot bypass the gate.
- Widgets must be iframe fragments and must only use allowlisted external dependencies.
- Long-running course generation, progress updates, and learner-fact extraction run through workers and require `DATABASE_URL`.
- Shared artifact contracts live in `packages/contracts`, not in app-local type files.
- Interactive component config schemas and calculations live in
  `apps/web/src/lib/interactive`; the Agent sees only the compact catalog prior
  in `packages/contracts/src/artifacts/interactive-catalog.mjs`.
- Update the relevant current-state document and `docs/README.md` navigation when
  a runtime path, tool, data owner, route, environment variable, or public
  capability changes.

## Contribution Workflow

Prefer a feature branch for issue work. Direct `main` commits should be limited
to local maintenance or explicitly requested cleanup.

1. Pick an issue and comment that you are taking it.
2. Create a dedicated branch for that issue.
3. Keep changes focused on that issue.
4. Open a separate pull request for each issue.
5. Include a summary, screenshots for UI changes, and testing notes.
6. Link the issue with `Closes #issue_number` or `Related to #issue_number`.
