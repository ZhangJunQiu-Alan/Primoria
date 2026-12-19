# Primoria Web Implementation Status

Status: current implementation inventory, code checked 2026-10-25.

`apps/web` is the active product surface and product-data owner. It is a
Next.js/React/TypeScript application backed by PostgreSQL and the self-hosted
AG-UI Agent runtime. The selected shared deployment uses managed Supabase
PostgreSQL/pgvector and private Supabase Storage for lesson images, accessed
server-side. Authentication and product writes remain Web-owned; there is no
browser Supabase SDK/Auth path. Local PostgreSQL remains an isolated/offline
option. See the [Chinese feature inventory](product/feature-inventory.md) for
page/API evidence and explicit implementation-versus-verification boundaries.

## Implemented product loop

- Self-owned email/password auth, sessions, password reset, and rate limiting. Password reset sends its link through Tencent SES; without SES configured (the hosted demo) the sign-in form hides "Forgot password?" and `/forgot` says recovery is off instead of offering a form that can only fail.
- Cold-start onboarding for learning goal, KG anchor, confirmed education
  stage/curriculum, optional background Facts intake, unchanged Tutor Style,
  first-course readiness, stale-run recovery, and asynchronous fact extraction
  after durable enqueue. Region only narrows uncommitted curriculum candidates;
  multi-candidate contexts require an inline learner choice.
- Main CopilotKit Tutor connected to the durable `primoria_tutor` runtime.
- Tutor style (Socratic / Feynman explain-plus-teach-back / Euclid) rendered as
  a system-prompt persona for the main Tutor and concept subagent; changeable
  in Settings; per-style real-model eval in `apps/agent/evals/tutor-style.v1.json`.
- Postgres-backed chat threads and New chat lifecycle.
- KG positioning across a 31-graph runtime registry with canonical,
  topic/concept closure, and goal-scoped routes; deterministic cross-subject
  targets where approved; generated/hybrid fallback for missing outcomes; and
  explicit infrastructure-failure handling. All 31 source graphs are approved;
  the 10 China/Singapore graphs, with their curricula and pedagogy records,
  were approved by the project owner on 2026-10-25.
- A cold-start routing gate (on by default; `PRIMORIA_REQUIRE_APPROVED_KG=0`
  opts out) selects approved graph anchors when available, without unregistering
  graphs or disabling existing-course resolution; it retains the full candidate
  library if no approved graphs exist.
- Concept-frontier course outline initialization (mastery-aware 2–3 concept
  lesson bundles), background title/description enrichment, lazy lesson
  generation, job recovery, and Jump ahead generation.
- One-block-at-a-time lesson reader plus course-aware Tutor rail.
- Text, analogy, image, visual, quiz, code, transfer, mind-map, slide, and
  worksheet block renderers.
- Natural-language course block rewrite, add, transform, remove, and move via
  owner-scoped Web APIs; selected text can narrow a rewrite. Code and mind-map
  edits persist, each saved over the block as the editor last knew it: code
  over the source and language it started from, a mind map over the root the
  server last stored. A save made from an older version (the assistant
  rewrote the block, another save landed first), for a block now of another
  type, or in a lesson being written again is refused with 409 and writes
  nothing; the refusal carries the lesson as the server holds it, the
  learner's code stays in the editor (with "Load the latest version" to take
  the server's code: a refusal that did not bring the lesson, such as an answer
  cut short or a 401, reads the course first, and the draft is dropped only
  once the reader has the block; a failed read, or one without the block,
  keeps it, and the editor is read-only meanwhile, with any change that comes
  through kept and the course read again before it is dropped; a read
  overtaken by a newer snapshot that removed or recreated the lesson leaves the
  draft for recovery, whether or not React has rendered that snapshot: the
  reader hands the draft store its course as it takes each update in; so does
  a course removed meanwhile, and a reader opened again on an older copy than
  the one read), and a mind
  map says so. A save whose outcome is unknown (the
  connection dropped, a server error, an unreadable answer) is sent again as
  it was before anything newer; the server takes a block that already holds
  the change (in the same language, for code) as saved. Code edits are a
  per-tab draft kept outside the editor: it survives moving to another step,
  a rewrite of the block into a language that cannot run here (the editor
  stays), and a rewrite into another type, a removal, or the removal of the
  whole course (the reader offers the code to copy); the editor shows the
  block as the reader has it only when nothing would be lost (no unsaved
  edit, no save on its way, unsettled or refused) and the reader's lesson is
  as new as the draft's last save. The editor takes in a new value in the
  commit that shows it, so keys typed in the same moment go to what is shown,
  and takes code with CRLF or CR line breaks in CodeMirror's `\n` form
  (tests run the shipped `@uiw/react-codemirror`). A lesson id recreated after
  its lesson was removed (folder sync) is ordered by creation time first; a
  draft belongs to one creation of its lesson, so an old draft is offered for
  recovery instead of standing in for the new block, and its save names that
  creation: the server refuses it (409 with the new lesson) rather than
  writing it into the new one or taking the new one's code as held, and
  refuses a save that names none (a tab opened before saves named it) the
  same way. The
  reader follows the job of the lesson the URL asks for even while it shows
  another (the requested one came back planned, or a snapshot missed it)
  until it is published. A mind map
  saves one change at a time after a short pause, including undo and redo
  (which Mind Elixir does not report) and a topic still open for typing when
  the page is hidden or the step is left (Escape and an empty topic save
  nothing); a draft that did not save is kept for when the step opens again,
  and closing the page with a change not saved asks first. The map opens
  through Mind Elixir 5's `init(data)` (tests run the installed bundle).
  Each save answers with its lesson as stored. Every write of a lesson's
  blocks or status raises the lesson's version, and the reader keeps the
  newer copy of each lesson whatever order answers arrive in (a save's
  answer, a polled or assistant-updated course read before it). Adding or
  removing a lesson (a remediation, a folder sync or rebuild) raises the
  course's version, and a course is read with its lessons in one statement,
  so an older course snapshot cannot drop a lesson added since or bring back
  one removed since. Save answers stream past 1 MB (Vercel's buffered cap is
  4.5 MB). Quiz questions holding code render in a block element, so the
  server's markup hydrates unchanged. The
  assistant's rewrite and transformation are written only over the block
  they were made from (409 `block_changed` if a learner's save landed
  meanwhile; 404 if the block was removed). Python/JavaScript run in a
  browser Web Worker with an execution
  timeout; Python loads Pyodide separately from that execution budget.
- Course library search, status filters, sorting, pagination, generation status,
  course deletion, and share management.
- Recoverable idempotent course quiz submissions (stable retry id across
  response loss/reload). A lesson takes quiz answers once it is fully
  generated (a preview's quiz set is not final); submissions to one lesson are
  serialized, and completion is judged from the lesson as stored then. The
  reader's Check button follows the quiz: disabled while the lesson generates
  or an answer saves, Continue once answered; a quiz rewritten under the same
  id starts over.
  When the open lesson's job stops without publishing (failed, or removed
  with its lesson) the reader reads the course again until the two agree; a
  failed lesson goes back to planned without its preview blocks. A course
  that is gone (404) ends the polling, the remediation dialog included, and
  the reader says so.
  The browser sends a digest of the quiz it showed (`quiz-definition.ts`,
  canonical JSON) and keys its retry id on it; answers to a quiz rewritten
  since are refused (409 `quiz_changed`) unless that submission was already
  recorded, which replays its result even if the block was since removed or
  made another kind. Each attempt stores the digest of the quiz it answered
  (`quiz_attempts.quiz_digest`, migration 0066): a lesson completes once every
  quiz has an attempt against its current definition (older attempts without
  one count as before).
- Lesson generation checkpoints are stored with the lesson's grounding key
  (concepts + source chunk refs on material graphs, a fixed value otherwise;
  `grounding` column): a later slice reuses only checkpoints with the same
  key, so a rebuild that changes it invalidates the plan and batches. The
  rebuild clears the preview of a generating lesson whose key changed, and
  both preview and final publication are refused (the job yields) when the
  key changed since the context was read. A refused preview starts no further
  batch, and the yield wins over a writer or image failure in the same slice
  (only a lost lease comes first, from any batch). Every image of a batch
  settles before a stop propagates. A material lesson's pictures are cached
  per owner and per grounding key, so a picture drawn from a deleted lecture
  is not reused.
- A hand-picked material-set course: the graph's model call runs outside any
  transaction; the graph, the course and its first job are then saved in one
  that holds the files (`settleMaterialSetCourse`), so a file deleted during
  the model call leaves nothing behind (409 `materials_changed`). A course of
  the set restored from the archive meanwhile is reused (second transaction);
  an existing course found there is held (FOR KEY SHARE) against deletion
  before its lessons are read. A picture the course editor draws for a block
  of a material course is cached for its lesson only (`editorImageScope`):
  nothing records which sources the lesson was written from, so it is kept
  apart from the worker's grounding-scoped pictures and from other lessons.
- Every job queue (lesson generation, lecture KG, learning progress,
  extractor, profile intake) and the tutor run store check a lease against the
  database clock after taking the job's row lock.
  Learning events, concept mastery, and exact
  persisted-next-lesson diagnosis/recommendations. Recommendation acceptance is
  atomic with lesson materialization; course completion events/rewards are
  deferred until a clean mastery decision.
- Server-authoritative solo progression with an idempotent XP ledger, eight
  guild ranks, three daily quests, course quest map, and ten Profile
  achievements. Full RPG presentation is Profile-only; older learning history
  is excluded by each player's progression start time.
- Durable onboarding/Settings intake jobs plus post-lesson Extractor jobs and
  reviewable/editable/dismissible learner facts across six categories.
- Immutable snapshot course sharing with idempotent import.
- Subject folders for uploaded materials (Unsorted inbox, lecture/reference
  roles, filename-number, AI, and manual lecture order) with per-lecture KG jobs
  (`material_kg_jobs` in the Extractor worker) assembled into one private folder
  KG, a lecture-by-lecture KG overview with mastery, and weakness-weighted
  single-choice folder quizzes with a reusable grounded question bank and
  rolling-window mastery, and one concept-frontier course per folder with
  "sync new content" for later lectures.
- Learner-uploaded study materials (`/materials`; PDF/DOCX/Markdown/TXT text
  extraction and chunking) that build owner-private `mat_*` course graphs with
  per-concept source citations, material-grounded lesson generation,
  concept-level source attribution, private lesson images, and no share links
  (`docs/product/learning-materials.md`).
- Global user-agnostic generated-image cache (owner-scoped only for material
  courses).
- Material-course Tutor retrieval over owner-scoped source chunks using BM25,
  optional pgvector similarity, and current-lesson sources, with citation and
  labelled-supplement prompt rules. This is course-rail-only; the main Tutor
  does not search personal materials.
- `/stats` numeric daily/lifetime summaries and a 30-day activity heatmap;
  `/weekly-report` event-based weekly totals, daily activity, best day, and
  courses worked on. Planned learning minutes are course estimates, not measured
  time spent. Neither page is an automated email report.
- Chinese/English interface dictionaries and separate content-language handling:
  labels inside a lesson's blocks (code runner, worksheet, transfer, image,
  quiz) follow the course's language; Tutor cards follow the interface.

Temporary chat quizzes do not write course mastery. Folder quizzes write
rolling-window mastery without question XP; their mastery transitions can count
toward quests/achievements. Uploads store extracted text, not original bytes,
and accept PDF/DOCX/Markdown/TXT up to 8 MiB per material; scanned-image OCR is
not implemented. Material courses and their images stay owner-private and
cannot be shared.

## Tutor and visualization

The active path is:

```text
Browser CopilotKit
→ /api/copilotkit
→ PrimoriaHttpAgent
→ internal POST /agent
→ apps/agent/src/graph.mjs
```

The chat panel is wrapped in an error boundary: a chat that fails to render
shows "Reload the chat" in its panel and leaves the course page working.
`@copilotkit/react-core@1.55.2-next.1` is patched
(`patches/@copilotkit__react-core@1.55.2-next.1.patch`, listed in
`pnpm-workspace.yaml`): its built-in state renderer threw "Agent not found"
while the runtime's agent list was still loading or failed, and now renders
nothing then. Drop the patch when upgrading past a release that fixes it.

Visualization is catalog-first:

- Versioned all-subject schema-driven React components selected through
  `open_interactive_component`; 54 registered components, with bounded catalog
  search instead of inlining the complete catalog above 40 entries.
- Authenticated Web stage 2 creates a full config or validated minimal patch.
- Interactive instances are owner-scoped database records with immutable initial
  configs and optimistic revisions for user control changes. Chat history restores
  completed tool signals, then reads the saved config without another model call.
  Each owner keeps the 2,000 most recently used instances (saved or reopened;
  `INTERACTIVE_COMPONENT_INSTANCE_MAX_PER_OWNER`); a pruned chat card regenerates
  through the budgeted POST path.
- Course VisualBlocks support the same versioned `engine: interactive` payload;
  Web validates generated and shared configurations before persistence. Both
  course and chat render the component directly with its explanation.
- A generated bilingual catalog index serves bounded read-only local retrieval;
  widgets and their schemas load on demand. Static acceptance replay uses these
  production widgets with captured configs and no application/model API access.
- Structured chart/diagram/STEM/algorithm/math/3D/wave/graph/molecule renderers
  handle off-catalog shapes with known contracts.
- `plan_visualization` + sandboxed `widgetRenderer` remains the custom fallback.
- Catalog, Web registry, Agent routing prior, React widget map, and default
  configs are protected by sync/render tests.
- `visualization.render` telemetry feeds the allowlisted internal report at
  `/internal/visualization-analytics`.
- A fixed 28-case fixture provides repeatable stage-1 routing evaluation.

HTML widgets run in a sandboxed iframe with validated dependency URLs, Primoria
theme tokens, SVG/form helpers, resize and prompt bridges, and deferred script
execution until streaming HTML settles and the authenticated shell-ready
handshake arrives. JSON generation rejects truncated outer values rather than
accepting a complete nested fragment. Course block writers retain the selected
model tier with non-thinking structured writes, and checkpoints invalidate when
the prompt/compiler or catalog context changes.

## Persistence and workers

PostgreSQL stores App/Auth/Course data, KG/pgvector data, chat history, sharing
snapshots, learner profile/facts, mastery, the progression ledger and
achievements, media, and durable jobs. Goal-scoped onboarding anchors persist
multiple target concept ids and scope. Courses use `scope_key` for exact
owner+scope reuse, allowing canonical and goal-specific courses from the same
KG to coexist. Durable Postgres job queues are consumed by the app's job
executor (`apps/web/src/lib/jobs/`, route `/api/internal/jobs/run`, kicked on
every enqueue and swept by cron):

- `lessonGeneration` (resumable slices with checkpoints);
- `learningProgress` (one running job per learner);
- `profileFactIntake` from onboarding/Settings, claimed before `extractor`;
- `lectureKg` for per-lecture `material_kg_jobs` (one running job per folder);
- `extractor` for lesson `extractor_jobs`;
- `agentRun` for tutor runs requeued before output.

The periodic Extractor reconciliation (a sweep step, at most once per interval)
only queues completion events whose course and
lesson still exist and belong to the event owner; stale events are retained and
filtered before the batch limit so they cannot block valid work.

The Agent owns only its isolated `agent_runtime` schema plus the existing
bounded owner-scoped course-card read. Web remains the owner of product writes.

The active lesson image store uses a private `lesson-media` bucket when
`SUPABASE_URL` and `SUPABASE_SECRET_KEY` are configured; without Storage config,
the media code supports PostgreSQL byte storage for local/isolated environments.
`/api/health` and `/api/health/ready` check DB/KG/embeddings and job-queue
backlog; `/api/health/live` is the separate liveness probe.

The optional `packages/memory`/Mem0 call sites belong to the retained standalone
`/api/courses/[id]/chat` API, not the active CopilotKit course rail. Teaching-form
experiments exist behind `PRIMORIA_METHOD_ARMS=1` and are off by default; see
[`teaching-method-experiment.md`](teaching-method-experiment.md).

## Runtime configuration

Start from `apps/web/.env.example`; copy relevant server-side provider and DB
values to `apps/agent/.env` for local Agent development.

```env
AI_PROVIDER=openai-compatible
OPENAI_BASE_URL=https://your-endpoint/v1
OPENAI_API_KEY=your-key
OPENAI_MODEL=gpt-5.4
AI_MODEL_FAST=your-fast-model
AI_MODEL_CONTENT=your-quality-model
AI_MODEL_TUTOR=your-tutor-model
DATABASE_URL=postgresql://primoria_app:primoria_dev@127.0.0.1:5432/primoria
DATABASE_SSL=disable
```

`AI_MODEL_CONTENT` is optional and applies to source comparison and causal
timeline configuration. When unset, those components use the normal default
model rather than `AI_MODEL_FAST`.

The selected DeepSeek split uses `deepseek-flash` for `AI_MODEL_TUTOR` and
`AI_MODEL_FAST`, while the Web default remains `deepseek-v4-pro`. The Agent's
Tutor override is independent of the Web course-generation model. DeepSeek
utility calls disable thinking; other Web fast-tier calls (including profile
intake and lesson fact distillation) explicitly use low
thinking effort. Other providers and the quality model keep their existing
behavior.

Production access to the internal visualization report additionally requires:

```env
PRIMORIA_ENABLE_INTERNAL_ANALYTICS=1
PRIMORIA_INTERNAL_EMAILS=operator@example.com
```

## Verification baseline

Primary gates:

```bash
pnpm --filter @primoria/web typecheck
pnpm lint
pnpm --filter @primoria/web test
pnpm catalog:validate
pnpm --filter @primoria/web test:interactive-routing
pnpm test:learning-goal-routing
pnpm --filter @primoria/agent typecheck
pnpm --filter @primoria/agent test
pnpm --filter @primoria/agent test:integration
pnpm build
```

DB-backed and browser suites remain separate CI gates. The routing fixture has
28 cases; validate-only checks and real-model evaluation are distinct. Older
successful real-model runs remain dated evidence, not a current guarantee;
rerun the evaluator after catalog or prompt changes.
Learning-goal routing has a permanent 1,726-case bilingual corpus with a
1,718-case minimum, gold-policy invariants, deterministic course-scope checks,
and a CI gate. Historical real-model results for the two reported production
regressions are recorded in `docs/knowledge-graph/learning-goal-routing.md`.

The fixture covers all 31 runtime graphs, including bilingual labels and manual
boundary coverage for the 10 China/Singapore graphs. The curriculum gate keeps
shared school subjects behind explicit goal context, explicit learner facts, or
clarification before course creation. Subjects are read from the learner's own
goal: intake answers added to it (such as "Math or science coursework") can
narrow the curriculum but do not name a second subject, and the deterministic
subject rules and the reading of a scope ("linear algebra for deep learning";
"a course for me now" names no purpose) apply to the learner's goal alone.
Exact topic anchors come from the goal, else from the intake "target" answer,
which the Tutor sends as a field of its own (never parsed back out of the
combined query, where a purpose answer could imitate it or a long one cut it
off). When the curriculum has to be asked, each subject chip starts at the
topic the goal or the target names in that subject, so picking one builds
that topic, not the whole subject. A name in Latin script is matched as whole
words, possibly as a plural; the goal's words are run together only where
punctuation joins them or where the name's own words meet, so neither
"examines" nor "a mine's" names "Amines", while "NodeJS", "Node.js" and
"Node JS" all name Node.js. A name in Chinese is found inside the text. A goal that matches nothing
gets the fallback message in the Tutor's language.

## Remaining hardening

Main Tutor requests enter a durable background gate before KG positioning/build.
Insufficient goals show exactly three option questions; the learning-course API
requires ready owner-scoped preparation. Tutor/content language is resolved
server-side. Scope and release requirements: `docs/product/course-preparation.md`.

### Deferred AI endpoint limits — 2026-10-29

User decision: defer review item 4 (AI endpoint rate limits) while the project
has no real users and is preparing for the presentation. This is a deferred
task, not a completed protection. Revisit before opening access to real users.
The remaining scope covers per-owner request and concurrent paid-work limits
for Tutor, course preparation, lesson generation/prewarm, model-backed block
edits, and material-course creation. Preserve cached/idempotent reuse and status
polling; return HTTP 429 with `Retry-After` when an applicable limit is reached.
Existing auth and interactive-component limits remain in place; quotas for the
other AI endpoints have not been decided or implemented.

### Known open review findings — 2026-12-19

User decision: ship the serverless branch with three findings from the last
code review left open (narrow timings, no data reaches the public repository).

1. Code-block conflict recovery: when a save is refused with the current
   lesson attached and the learner leaves and reopens the lesson before that
   refusal arrives, the reopened page may hold an older copy; "Load the latest
   version" then drops the draft without that copy being brought up to date.
   Fix: check the open reader for the refused lesson's version when the draft
   is dropped, and read the latest version again when it does not hold it.
2. The recovery panel's Discard button stays enabled while "Load the latest
   version" is still reading, and does nothing until that read ends. Fix:
   disable it while loading.
3. `backup-verify.sh` checks the inherited `TMPDIR` before downloading, while
   the restore drill resolves `TMPDIR` again after sourcing its backup
   environment file. A `TMPDIR` inside the checkout set only in that file is
   refused by the drill after the download, not before (the dump still never
   lands in the checkout).

### Course preparation and product hardening

Tutor-triggered course preparation shares browser deadlines in
`apps/web/src/lib/courses/course-build-timeouts.ts`: positioning waits up to
120 seconds, outline preparation up to 180 seconds, and a pending course card
becomes stale after their combined budget plus 30 seconds (330 seconds). These
are maximum waits, not added delays. First-lesson generation remains an
independent durable worker job. Server model deadlines, Tutor streaming and
onboarding preparation retain their separate lifecycles; durable polling for
the initial preparation request remains future work.

1. Review the high root-concept counts reported by `validate:kg` for all 10 new
   graphs; add justified prerequisite coverage or explicitly approve the entry
   points rather than suppressing the warnings.
2. Accumulate 2–4 weeks of real visualization traffic before selecting the
   next component batch.
3. Deepen high-value humanities interactions before optimizing for component count.
4. Close the full remediation/resume loop, including cross-graph prerequisites.
5. Improve learner-fact extraction quality, review, correction, and decay.
6. Observe XP pace and quest completion quality before changing the fixed
   launch economy; do not add competitive or social progression implicitly.
7. Keep browser QA representative across text, visual, code, quiz, worksheet,
   course sharing, onboarding, and Tutor patch flows.
8. Reduce Stage-2 learning-goal routing latency while preserving the fail-closed
   KG coverage policy.
