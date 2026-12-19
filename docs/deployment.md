# Deployment (Vercel + Supabase)

Production is one Vercel project (Hobby) running the Next.js app in
`apps/web`, plus the Supabase project Primoria (`rygafvlzzkvqhhenajzi`,
Singapore) for PostgreSQL/pgvector, lesson-image Storage, pg_cron, pg_net and
Vault. There is no other server: the tutor runs inside the app's functions and
background jobs run in the app's executor route. The separate English_Primoria
Supabase project is unrelated. Authentication is Primoria's own
users/identities/sessions; no Supabase browser SDK or Supabase Auth is used.

| Piece | Where | Notes |
|---|---|---|
| Pages, API routes, tutor | Vercel functions, `sin1` | fluid compute, `maxDuration` 300 s on long routes |
| Background jobs | `POST /api/internal/jobs/run` | kicked by every enqueue; slices of ≤ 270 s from the request's arrival |
| Safety-net sweep | `/api/internal/jobs/sweep` | Supabase Cron every minute (only when needed), Vercel Cron daily |
| Database | Supabase Transaction pooler (6543) | runtime role `primoria_runtime` |
| Migrations | developer machine | migration role `primoria_migrator`, Session pooler (5432) |
| Lesson images | Supabase Storage `lesson-media` | server-side secret key only |

Platform limits that shape the code: a request body is at most 4.5 MB (files
are uploaded in parts; a saved code block is capped at 100,000 characters, a
mind map at 200 KB of UTF-8 (the editor says when a change was not saved), and
each text field of the course Tutor's context at
20,000), so is a buffered response (file bytes are streamed, and so is any
whole-course JSON past 1 MB: `jsonResponse`);
a function lives at most 300 s, counted from the request's arrival, which the
proxy stamps on every request (long routes run inside a budget that ends at
285 s, jobs yield and resume, a tutor run stops and reports before the
limit); Hobby cron runs at most daily (Supabase Cron covers the minute-level
safety net); and the free database holds 500 MB (uploads and chat attachments
have per-account caps and are pruned).

## Local connection and commands

Copy `.env.supabase.example` to the ignored `.env.supabase` and provide distinct
`primoria_runtime` and `primoria_migrator` credentials. The runtime URL uses
Transaction pooling on port 6543; the migration URL keeps Session pooling on
port 5432 because the KG migration holds a session advisory lock. Runtime code
uses no session-level features (advisory locks, LISTEN/NOTIFY, session `SET`),
and both Postgres clients send unnamed statements (`prepare: false` /
node-postgres defaults). Both URLs use `sslmode=verify-full`.
`NODE_EXTRA_CA_CERTS` loads the bundled public Supabase CA before Node starts.
Certificate source:
https://supabase-downloads.s3-ap-southeast-1.amazonaws.com/prod/ssl/prod-ca-2021.crt

```bash
pnpm db:bootstrap
pnpm dev
# Other commands needing the managed database:
node scripts/with-database-env.mjs runtime pnpm --filter @primoria/web db:check
```

Root commands select cloud connections when `.env.supabase` exists. Explicit
connections take priority, preserving isolated regression databases and CI.
Direct `pnpm --filter` commands do not load the root connection file: use the
wrapper above. Local `.env.local` database values remain for offline testing.

`pnpm dev` on the managed database works on production data, and its executor
would claim production jobs. Set `PRIMORIA_JOB_DISPATCH=off` in
`apps/web/.env.local` before developing against it: this checkout then runs
no background jobs (enqueues do not kick, the local `jobs:cron` does not
sweep, and the executor routes answer 503), and jobs it enqueues wait for the
production executor. The tutor still runs in the request.

Pool sizes follow the runtime URL unless set explicitly (`DATABASE_POOL_MAX`
for the app, `KG_DATABASE_POOL_MAX` for the knowledge graph,
`AGENT_DATABASE_POOL_MAX` for each of the tutor runtime's two pools, its run
store and checkpointer). The tutor's course-card tool has its own client with
one connection. Defaults per function instance:

| Pool | Session pooler (5432) | Transaction pooler (6543) |
|---|---|---|
| App (Drizzle) | 1 | 5 |
| Knowledge graph | 1 | 2 |
| Tutor run store | 1 | 4 |
| Tutor checkpointer | 1 | 4 |
| Tutor course card (fixed) | 1 | 1 |

The Session pooler allows 15 clients for the runtime role, one per
connection (5 per instance with these defaults). Production uses the
Transaction pooler, which multiplexes the pools, and `.env.vercel.example`
sets `AGENT_DATABASE_POOL_MAX=2` (so at most 5 + 2 + 2 + 2 + 1 = 12
connections per warm instance). TLS verification stays enabled.

The app never runs DDL at startup; root `pnpm dev` bootstraps with the migration
credential first.

`pnpm db:initialize:kg` imports all 31 graphs and calls the embedding provider.
Do not repeat it just to start the app. The September 29 migration reused 2,035
local MiniMax vectors after verifying every node key, embedding input text and
model version against current sources. On October 25 the ten approved
China/Singapore graphs and the 234 cross-graph edges were re-imported with
`db:seed:kg <graph>` / `db:seed:kg-cross`, and the four graphs whose embedding
inputs changed were re-embedded with `db:seed:kg-embeddings <graph>` (2,043
vectors); a read-only comparison then found no row or `embed_text` drift across
all 31 graphs. Import never changes review status.

## Role and API boundary

Administrators provision two LOGIN roles with independent passwords:
`primoria_migrator` owns public/agent_runtime and has database CREATE;
`primoria_runtime` has CONNECT and application DML/sequence/function privileges.
Neither has SUPERUSER, CREATEDB, CREATEROLE or BYPASSRLS. Administrators install
vector in public before bootstrap. Do not run the app with the project admin.

Before creating tables, revoke schema access and object/default privileges for
PUBLIC, anon, authenticated and service_role in both application schemas.
Grant runtime DML on existing and future application tables, sequence usage and
function execution. Apply default grants to the actual migration owner.
The September 29 setup verified no API-role table grants in public or
agent_runtime and no runtime permission to create schemas or tables.
Keep Supabase-owned auth, storage, realtime and extension schemas intact.
Repository KG SQL, Drizzle and Agent migrations remain the schema authorities
(`supabase/cron/` holds only the cron safety net, installed by script);
do not introduce a second supabase/migrations history.

## Lesson image Storage

`media_assets` keeps image metadata and `storage_path`; the bytes live in the
private `lesson-media` bucket (`PRIMORIA_MEDIA_BUCKET`). The app (pages and
lesson-generation jobs) reads and writes it server-side with `SUPABASE_URL` and
`SUPABASE_SECRET_KEY`; browsers only ever fetch
`/api/media/assets/[assetId]`. Use a secret key (`sb_secret_...`, sent on
`apikey`) or the legacy service_role key. It bypasses Storage policies but the
application schemas revoke service_role grants, so it cannot read app tables
through the Data API. Storage-only S3 access keys would narrow it further and
need a SigV4 client. Without these variables, bytes stay in Postgres.

Rows written before Storage keep their in-row `data_base64` and still serve.
Move them once, then reclaim the space:

```bash
pnpm media:migrate-storage             # dry run, lists rows to move
pnpm media:migrate-storage -- --apply  # creates the bucket if missing, uploads, verifies, clears data_base64
```

Then run `VACUUM (FULL) media_assets;` in the SQL editor. Free-plan Storage is
1 GB with 5 GB/month egress shared with the database.

## Vercel project

- Root directory `apps/web`, framework Next.js, Node 24 (`engines` in
  `apps/web/package.json`; Vercel's Node 22 runtime cannot `require()` the ES
  modules jsdom 29 loads, so the Mermaid validation worker failed to start and
  every diagram was rejected as invalid). Keep "Include files
  outside the root directory" on: the build needs `apps/agent` and `packages/*`
  from the pnpm workspace.
- `apps/web/vercel.json` pins the region (`sin1`, next to the database) and the
  daily sweep cron.
- Environment variables: every name is in `.env.vercel.example`. Set them for
  Production. `DATABASE_SSL_CA` takes the Supabase root CA as PEM, PEM with
  literal `\n`, or base64, because functions cannot read `docker/certs/`.
  `NEXT_PUBLIC_*` values are baked in at build time: redeploy after changing one.
- Preview deployments share the production database. If you use them, set
  `PRIMORIA_JOB_DISPATCH=off` for Preview so preview code never runs production
  jobs (no kicks; its executor routes answer 503).
- Turnstile (if `NEXT_PUBLIC_TURNSTILE_SITE_KEY` is set): add the production
  hostname to the widget's hostname list in Cloudflare.

## Database migrations

Migrations run from a developer machine against the Session pooler with the
migration role, never from a function:

```bash
pnpm db:bootstrap     # KG SQL, Drizzle App/Auth/Course, agent_runtime + checkpoints
```

Every migration must stay backward compatible with the code still serving
traffic (add, never rename or drop in the same release): the previous deployment
keeps running until the new one is promoted.

## Cron safety net

```bash
SUPABASE_ACCESS_TOKEN=... SUPABASE_PROJECT_REF=rygafvlzzkvqhhenajzi \
PRIMORIA_APP_BASE_URL=https://<production-domain> \
PRIMORIA_INTERNAL_SECRET=<same value as in Vercel> \
node scripts/setup-supabase-cron.mjs
```

The script stores the base URL and secret in Vault and installs
`supabase/cron/primoria-jobs-tick.sql`: `primoria_ops.jobs_need_sweep()` checks
the job tables and `agent_runtime.runs` every minute, and only when work is
stuck does `primoria_ops.jobs_tick()` POST the sweep route through pg_net.
Rerun it whenever the domain or the secret changes.

Supabase pauses a Free project after a week without user database activity, and
a paused project also stops pg_cron. The daily Vercel Cron call comes from
outside and runs the maintenance sweep through the pooler (it claims maintenance
slots and prunes old rows), so the project sees database activity every day
even when nobody uses the app.

## Release sequence

1. Run the full regression locally (`pnpm test:regression`).
2. Back up (`scripts/pg-backup.sh`, see the README), then apply migrations
   (`pnpm db:bootstrap` with `.env.supabase`): Drizzle and the Agent runtime
   migrations are additive, so the running deployment keeps working.
3. Deploy: push to the production branch, or `vercel deploy --prod` from the
   repository root.
4. Check `https://<domain>/api/health` returns `"status":"ok"`.
5. Walk the learner journeys on production: sign-in, onboarding to a generated
   first lesson, a quiz submission, tutor chat (stream, Stop, an attachment),
   course creation from the tutor, a material upload above 4.5 MB, course
   sharing, and a password-reset email.

## Moving off the old server (one time)

The database was first served by a VPS whose worker processes claim the same
queues (`agent_runtime.runs`, the job tables). They run older code: they do
not send images to the model, do not honour the newer stop and lease rules,
and would claim work the Vercel functions created. The two must never consume
work at the same time:

1. Stop every worker on the old server (agent run worker, lesson, extractor
   and progress workers), then its web app. From here the database is idle.
2. Back up (`PRIMORIA_BACKUP_LOCAL_ONLY=1 scripts/pg-backup.sh` keeps the dump
   on this machine), then `pnpm db:bootstrap` with `.env.supabase`.
3. Deploy to Vercel and set up the cron (`node scripts/setup-supabase-cron.mjs`).
   Work the old server left queued or running is picked up by the first
   sweep (expired leases are recovered).
4. Walk the release checks below, then point the domain at Vercel and update
   the hostnames of the email sender and Turnstile.

The old server is not started again against this database; rolling back
means promoting an earlier Vercel deployment.

## Rollback

Vercel keeps every deployment: promote the previous one ("Instant Rollback").
Because migrations are additive, the previous code runs against the new schema.
Queued jobs survive a rollback; running ones are recovered by the sweep when
their 2-minute lease expires.

