# Primoria Documentation Map

Current managed-database deployment: [Supabase deployment](supabase-deployment.md).

This index defines which documents describe the current product and which are
design references or dated implementation evidence. When documents disagree,
use the priority order below and verify behavior against the code.

## Source-of-truth order

1. Runtime contracts, schemas, package scripts, and tests in the repository.
2. `README.md` for setup, operations, deployment, and the active architecture.
3. `AGENTS.md` and `CLAUDE.md` for repository constraints used by coding agents.
4. Current-state documents listed below.
5. Dated records inside current documents, which must not override current code.

## Current product and architecture

- [`product/course-preparation.md`](product/course-preparation.md) — Tutor background option questions, durable Web build gate, per-course background and reply-language resolution.
- [`product/feature-inventory.md`](product/feature-inventory.md) — Chinese code-checked feature inventory (2026-10-25): user entry points, implementation paths, limits, gated/internal capabilities, and verification boundaries.
- [`product/feature_specification.md`](product/feature_specification.md) — current product behavior, ownership boundaries, implemented capabilities, and roadmap.
- [`product/facts-intake.md`](product/facts-intake.md) — onboarding structured education context, optional background Facts intake, queue lifecycle, classification, and mastery boundary.
- [`product/gamification.md`](product/gamification.md) — implemented private guild Profile, reward rules, and safe modification points.
- [`product/learning-materials.md`](product/learning-materials.md) — implemented learner uploads, owner-private `mat_*` graphs, grounded lessons and course-rail RAG Q&A; subject-folder quizzes/course sync, privacy boundaries, and remaining work.
- [`product/subject-folders.md`](product/subject-folders.md) — NotebookLM-style subject folders; folders, per-lecture KGs assembled into one folder KG, weakness-weighted multiple-choice quizzes that feed mastery, and one course per folder KG with "sync new content" are all implemented.
- [`product-architecture.md`](product-architecture.md) — current modular-monolith-plus ownership, data flow, workers, and adaptive-learning boundaries.
- [`web-implementation-status.md`](web-implementation-status.md) — concise implementation inventory and remaining hardening work.
- [`long-horizon-learning-principles.md`](long-horizon-learning-principles.md) — stable product principles behind the adaptive loop.
- [`用户意图.md`](用户意图.md) — current Tutor intent taxonomy and tool-routing expectations.

## Interactive visualization

- [`交互组件规范.md`](交互组件规范.md) — canonical production component contract, routing flow, file boundaries, and acceptance gates.
- [`visualization-interface-contract.md`](visualization-interface-contract.md) — shared component, versioned course payload, reference inventory, and October 2026 batch handoff responsibilities.

## Knowledge graph

- [`knowledge-graph/catalog.md`](knowledge-graph/catalog.md) — current 31-graph runtime inventory, approval-state split, China/Singapore corpus, routing coverage, and remaining content warnings.
- [`knowledge-graph/learning-goal-routing.md`](knowledge-graph/learning-goal-routing.md) — canonical KG-vs-goal-subgraph-vs-generated-course policy, persisted scope identity, and permanent regression corpus.
- [`knowledge-graph/import-runbook.md`](knowledge-graph/import-runbook.md) — validation, schema, import, cross-graph edges, embeddings, and derived artifacts.
- [`knowledge-graph/topic-grain-standards.md`](knowledge-graph/topic-grain-standards.md) — concept granularity and prerequisite-edge rules.

## Operations and engineering

- [`deployment-preflight.md`](deployment-preflight.md) — production release, privileges, verification, rollback, and recovery.
- [`image-prewarm-handoff.md`](image-prewarm-handoff.md) — Codex built-in image generation runbook for standard English concept images: October 2026 Supabase import, current exporter limit, teaching-first review, provenance, verification, and rollback.
- [`dependency-security.md`](dependency-security.md) — production audit policy, overrides, and accepted non-blocking findings.
- [`integration-regression-testing.md`](integration-regression-testing.md) — approved critical-journey regression architecture, deterministic test data, CI layers, and release gates.
- [`tutor-benchmark.md`](tutor-benchmark.md) — Stage 0 Tutor answer-quality fixture, deterministic scoring contract, live-call lock, and report format.
- [`teaching-method-experiment.md`](teaching-method-experiment.md) — randomized delivery-form assignment, the structural guards that keep it safe, and how to read the method-versus-outcome result.
- [`Primoria中文TutorBench-v1-审阅稿.md`](Primoria中文TutorBench-v1-审阅稿.md) — 20 个中文学习者画像与 60 个来源约束任务的逐条人工审阅稿。

## Future product vision

- [`vision/multi-agent-classroom.md`](vision/multi-agent-classroom.md) — unapproved multi-Agent, classroom, and marketplace direction plus decision gates.
- [`vision/memory-and-goal-space.md`](vision/memory-and-goal-space.md) — unapproved Goal Space and additional memory-layer direction.

## Maintenance rule

Update documentation in the same change when a modification affects any of the
following: runtime path, tool name, data owner, schema command, environment
variable, route, component catalog, public capability, or release gate. Keep
historical reports dated and add a current-status addendum instead of rewriting
their original evidence as though it happened later.
