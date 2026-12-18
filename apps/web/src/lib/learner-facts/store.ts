import { and, desc, eq, sql } from "drizzle-orm";
import { getDb, hasDatabaseUrl, type DbOrTx, type DbTransaction } from "../db/client";
import { learnerFacts } from "../db/schema";
import type {
  EducationCurriculum,
  FactCategory,
  FactEvidence,
  KnowledgeBackground,
  LearnerFact,
  LearnerProfile,
} from "../learner-profile/types";
import { EDUCATION_CURRICULUM_LABELS } from "../learner-profile/education-context";

// Owner-scoped access to distilled learner facts. Written from the Extractor
// worker (explicit ownerId, no request session); read by lesson generation, the
// tutor route, and the Settings "Facts About You" surface. Mirrors the
// owner-store pattern used for concept mastery.

// One resolved op from the distiller. `skip` never reaches the store (it is a
// no-op the distiller resolves), but is kept in the union so callers can pass the
// full result through without filtering.
export type FactExtractionOp =
  | { op: "add"; text: string; category: FactCategory; confidence?: number | null; evidence: FactEvidence }
  | { op: "reinforce"; factId: string; confidence?: number | null; evidence: FactEvidence }
  | { op: "skip" };

/** Every writer that reads a learner's facts and then writes from what it read
 * (lesson extraction, profile intake, onboarding sync, manual add) takes this
 * lock inside its transaction first, so two writers never plan from the same
 * snapshot (lost evidence, duplicate facts). Take it after the writer's own
 * job fence. */
export async function lockOwnerFacts(tx: DbOrTx, ownerId: string): Promise<void> {
  await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended(${`primoria:facts:${ownerId}`}, 0))`);
}

function withOwnerFacts<T>(ownerId: string, work: (tx: DbTransaction) => Promise<T>): Promise<T> {
  return getDb().transaction(async (tx) => {
    await lockOwnerFacts(tx, ownerId);
    return work(tx);
  });
}

function randomId() {
  return `fact_${Math.random().toString(36).slice(2, 10)}${Date.now().toString(36)}`;
}

export function normalizeFactText(text: string) {
  return text.trim().toLowerCase().replace(/\s+/g, " ");
}

const SEMANTIC_STOP_WORDS = new Set([
  "a", "an", "the", "i", "me", "my", "am", "is", "are", "was", "were",
  "at", "in", "on", "of", "to", "currently", "previously", "really", "very",
]);

function semanticTokens(text: string) {
  return text
    .normalize("NFKC")
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, " ")
    .trim()
    .split(/\s+/)
    .filter((token) => token && !SEMANTIC_STOP_WORDS.has(token))
    .map((token) => token.replace(/(?:ing|ed|es|s)$/u, ""));
}

export function isLikelySemanticFactDuplicate(left: string, right: string) {
  const normalizedLeft = normalizeFactText(left);
  const normalizedRight = normalizeFactText(right);
  if (normalizedLeft === normalizedRight) return true;
  const leftNegated = /\b(?:no|not|never|don't|doesn't|didn't)\b|不|没|无/u.test(normalizedLeft);
  const rightNegated = /\b(?:no|not|never|don't|doesn't|didn't)\b|不|没|无/u.test(normalizedRight);
  if (leftNegated !== rightNegated) return false;

  const leftCompact = normalizedLeft.normalize("NFKC").replace(/[^\p{L}\p{N}]+/gu, "").replace(/[我也很正目前现在]/gu, "");
  const rightCompact = normalizedRight.normalize("NFKC").replace(/[^\p{L}\p{N}]+/gu, "").replace(/[我也很正目前现在]/gu, "");
  if (/\p{Script=Han}/u.test(leftCompact + rightCompact)) {
    const shorter = leftCompact.length <= rightCompact.length ? leftCompact : rightCompact;
    const longer = leftCompact.length <= rightCompact.length ? rightCompact : leftCompact;
    return shorter.length >= 4 && longer.includes(shorter);
  }

  const leftTokens = new Set(semanticTokens(left));
  const rightTokens = new Set(semanticTokens(right));
  if (leftTokens.size < 2 || rightTokens.size < 2) return false;
  let overlap = 0;
  for (const token of leftTokens) if (rightTokens.has(token)) overlap += 1;
  return overlap / Math.min(leftTokens.size, rightTokens.size) >= 0.8;
}

export type OnboardingFactInput =
  | { kind: "learning_goal"; value: string | null }
  | { kind: "knowledge_background"; value: KnowledgeBackground | null }
  | { kind: "curriculum_system"; value: EducationCurriculum | null };

export type OnboardingFactDescriptor = {
  sourceId: string;
  text: string;
  category: FactCategory;
};

export function buildOnboardingFact(input: OnboardingFactInput): OnboardingFactDescriptor | null {
  if (!input.value) return null;

  if (input.kind === "learning_goal") {
    const goal = input.value.trim();
    return goal
      ? { sourceId: "onboarding:learning_goal", text: `Wants to learn: ${goal}`, category: "goal" }
      : null;
  }

  if (input.kind === "knowledge_background") {
    const labels: Record<KnowledgeBackground, string> = {
      middle_school: "Middle school",
      high_school: "High school",
      undergraduate: "University",
      graduate: "Graduate",
    };
    return {
      sourceId: "onboarding:knowledge_background",
      text: `Knowledge background: ${labels[input.value]}`,
      category: "prior_knowledge",
    };
  }

  return {
    sourceId: "onboarding:curriculum_system",
    text: `Curriculum: ${EDUCATION_CURRICULUM_LABELS[input.value]}`,
    category: "profile_context",
  };
}

function hasEvidenceSource(fact: LearnerFact, sourceId: string) {
  return fact.evidence.some((evidence) => evidence.eventIds.includes(sourceId));
}

export async function syncOnboardingFact(ownerId: string, input: OnboardingFactInput): Promise<void> {
  if (!ownerId || !hasDatabaseUrl()) return;
  const sourceId = `onboarding:${input.kind}`;
  const descriptor = buildOnboardingFact(input);
  await withOwnerFacts(ownerId, async (tx) => {
  const existing = await listAllFactsForExtraction(ownerId, tx);
  const sourced = existing.find((fact) => hasEvidenceSource(fact, sourceId));

  if (!descriptor) {
    if (sourced) {
      await tx
        .update(learnerFacts)
        .set({ status: "dismissed", updatedAt: new Date() })
        .where(and(eq(learnerFacts.ownerId, ownerId), eq(learnerFacts.id, sourced.id)));
    }
    return;
  }

  const now = new Date();
  const evidence: FactEvidence = { lessonId: null, eventIds: [descriptor.sourceId], at: now.toISOString(), source: "onboarding" };
  if (sourced) {
    await tx
      .update(learnerFacts)
      .set({
        text: descriptor.text,
        category: descriptor.category,
        status: "active",
        confidence: 1,
        evidence: [evidence],
        occurrences: 1,
        sourceLessonId: null,
        lastSeenAt: now,
        updatedAt: now,
      })
      .where(and(eq(learnerFacts.ownerId, ownerId), eq(learnerFacts.id, sourced.id)));
    return;
  }

  await tx.insert(learnerFacts).values({
    id: randomId(),
    ownerId,
    text: descriptor.text,
    category: descriptor.category,
    status: "active",
    confidence: 1,
    evidence: [evidence],
    occurrences: 1,
    sourceLessonId: null,
    lastSeenAt: now,
    createdAt: now,
    updatedAt: now,
  });
  });
}

export async function syncOnboardingProfileFacts(
  profile: Pick<LearnerProfile, "ownerId" | "learningGoal" | "knowledgeBackground" | "curriculumSystem">,
): Promise<void> {
  await syncOnboardingFact(profile.ownerId, { kind: "learning_goal", value: profile.learningGoal });
  await syncOnboardingFact(profile.ownerId, { kind: "knowledge_background", value: profile.knowledgeBackground });
  await syncOnboardingFact(profile.ownerId, { kind: "curriculum_system", value: profile.curriculumSystem });
}

// Planned mutation for one op, decided purely from the current facts. Pure so the
// dedup/idempotency rules are unit-testable without a database.
export type FactMutation =
  | { kind: "insert"; text: string; category: FactCategory; confidence: number | null; evidence: FactEvidence }
  | { kind: "update"; factId: string; occurrences: number; evidence: FactEvidence[]; confidence: number | null; sourceLessonId: string | null }
  | { kind: "skip" };

export type FactPlan = { mutations: FactMutation[]; added: number; reinforced: number; skipped: number };

// Decide what each op becomes given the current facts:
//  - add → skip if an existing fact (active OR dismissed tombstone) has the same
//    normalized text; otherwise insert.
//  - reinforce → skip if the fact is missing/dismissed, or already has evidence
//    for this lessonId (re-run guard); otherwise bump occurrences + append.
function sameWords(text: string) {
  return text.trim().replace(/\s+/g, " ");
}

export function planFactMutations(existing: LearnerFact[], ops: FactExtractionOp[], seen?: LearnerFact[]): FactPlan {
  const byId = new Map(existing.map((f) => [f.id, f]));
  // The facts the model was shown: a reinforcement applies only to a fact
  // that still says what the model saw (the learner may have edited it).
  const seenById = seen ? new Map(seen.map((f) => [f.id, f])) : null;
  // Track normalized text seen so duplicate adds within one batch also collapse.
  const seenNorm = new Map(existing.map((f) => [normalizeFactText(f.text), f] as const));
  const seenFacts = [...existing];
  const occByIdInBatch = new Map<string, number>();
  const evByIdInBatch = new Map<string, FactEvidence[]>();
  const mutations: FactMutation[] = [];
  let added = 0;
  let reinforced = 0;
  let skipped = 0;

  for (const op of ops) {
    if (op.op === "skip") {
      mutations.push({ kind: "skip" });
      skipped += 1;
      continue;
    }

    if (op.op === "add") {
      const norm = normalizeFactText(op.text);
      if (seenNorm.has(norm) || seenFacts.some((fact) =>
        fact.category === op.category && isLikelySemanticFactDuplicate(fact.text, op.text))) {
        mutations.push({ kind: "skip" });
        skipped += 1;
        continue;
      }
      seenNorm.set(norm, { text: op.text } as LearnerFact);
      seenFacts.push({ text: op.text, category: op.category } as LearnerFact);
      mutations.push({ kind: "insert", text: op.text, category: op.category, confidence: op.confidence ?? null, evidence: op.evidence });
      added += 1;
      continue;
    }

    // reinforce
    const target = byId.get(op.factId);
    const shown = seenById?.get(op.factId);
    // Exact text (whitespace aside): a change of case can change the meaning
    // (mW and MW), unlike the duplicate check above.
    const changedSinceShown = seenById !== null
      && (!shown || sameWords(shown.text) !== sameWords(target?.text ?? "") || shown.category !== target?.category);
    if (!target || target.status !== "active" || changedSinceShown) {
      mutations.push({ kind: "skip" });
      skipped += 1;
      continue;
    }
    const baseEvidence = evByIdInBatch.get(op.factId) ?? target.evidence;
    if (baseEvidence.some((e) => e.lessonId === op.evidence.lessonId)) {
      mutations.push({ kind: "skip" });
      skipped += 1;
      continue;
    }
    const baseOcc = occByIdInBatch.get(op.factId) ?? target.occurrences;
    const nextEvidence = [...baseEvidence, op.evidence];
    const nextOcc = baseOcc + 1;
    occByIdInBatch.set(op.factId, nextOcc);
    evByIdInBatch.set(op.factId, nextEvidence);
    mutations.push({
      kind: "update",
      factId: op.factId,
      occurrences: nextOcc,
      evidence: nextEvidence,
      confidence: op.confidence ?? target.confidence,
      sourceLessonId: op.evidence.lessonId ?? target.sourceLessonId,
    });
    reinforced += 1;
  }

  return { mutations, added, reinforced, skipped };
}

function rowToFact(row: typeof learnerFacts.$inferSelect): LearnerFact {
  return {
    id: row.id,
    ownerId: row.ownerId,
    text: row.text,
    category: row.category as FactCategory,
    status: row.status as "active" | "dismissed",
    confidence: row.confidence === null ? null : Number(row.confidence),
    evidence: Array.isArray(row.evidence) ? (row.evidence as FactEvidence[]) : [],
    occurrences: row.occurrences,
    sourceLessonId: row.sourceLessonId,
    lastSeenAt: row.lastSeenAt ? row.lastSeenAt.toISOString() : null,
    createdAt: row.createdAt ? row.createdAt.toISOString() : null,
    updatedAt: row.updatedAt ? row.updatedAt.toISOString() : null,
  };
}

export async function listActiveFacts(ownerId: string): Promise<LearnerFact[]> {
  if (!ownerId || !hasDatabaseUrl()) return [];
  const rows = await getDb()
    .select()
    .from(learnerFacts)
    .where(and(eq(learnerFacts.ownerId, ownerId), eq(learnerFacts.status, "active")))
    .orderBy(desc(learnerFacts.lastSeenAt));
  return rows.map(rowToFact);
}

// Every fact (active + dismissed) so the distiller can reinforce existing facts
// and avoid re-creating ones the learner has dismissed. Accepts an optional
// executor so it can read the current state inside the apply transaction.
export async function listAllFactsForExtraction(ownerId: string, executor: DbOrTx = getDb()): Promise<LearnerFact[]> {
  if (!ownerId || !hasDatabaseUrl()) return [];
  const rows = await executor.select().from(learnerFacts).where(eq(learnerFacts.ownerId, ownerId));
  return rows.map(rowToFact);
}

// Execute a planned set of mutations on a caller-supplied executor (db or tx).
export async function applyFactPlan(executor: DbOrTx, ownerId: string, plan: FactPlan): Promise<void> {
  const now = new Date();
  for (const m of plan.mutations) {
    if (m.kind === "insert") {
      await executor.insert(learnerFacts).values({
        id: randomId(),
        ownerId,
        text: m.text,
        category: m.category,
        status: "active",
        confidence: m.confidence,
        evidence: [m.evidence],
        occurrences: 1,
        sourceLessonId: m.evidence.lessonId,
        lastSeenAt: now,
        createdAt: now,
        updatedAt: now,
      });
    } else if (m.kind === "update") {
      await executor
        .update(learnerFacts)
        .set({
          occurrences: m.occurrences,
          evidence: m.evidence,
          confidence: m.confidence,
          sourceLessonId: m.sourceLessonId,
          lastSeenAt: now,
          updatedAt: now,
        })
        .where(and(eq(learnerFacts.ownerId, ownerId), eq(learnerFacts.id, m.factId)));
    }
  }
}

export async function dismissFact(ownerId: string, factId: string): Promise<void> {
  if (!ownerId || !hasDatabaseUrl()) return;
  await withOwnerFacts(ownerId, (tx) => tx
    .update(learnerFacts)
    .set({ status: "dismissed", updatedAt: new Date() })
    .where(and(eq(learnerFacts.ownerId, ownerId), eq(learnerFacts.id, factId))));
}

export async function addManualFact(ownerId: string, text: string, category: FactCategory): Promise<LearnerFact | null> {
  if (!ownerId || !hasDatabaseUrl()) return null;
  const cleanText = text.trim().replace(/\s+/g, " ");
  if (!cleanText) return null;
  const now = new Date();
  const factId = await withOwnerFacts(ownerId, async (tx) => {
  const existing = await listAllFactsForExtraction(ownerId, tx);
  const same = existing.find((fact) => normalizeFactText(fact.text) === normalizeFactText(cleanText));

  if (same) {
    await tx
      .update(learnerFacts)
      .set({
        text: cleanText,
        category,
        status: "active",
        confidence: 1,
        lastSeenAt: now,
        updatedAt: now,
      })
      .where(and(eq(learnerFacts.ownerId, ownerId), eq(learnerFacts.id, same.id)));
    return same.id;
  }

  const id = randomId();
  const evidence: FactEvidence = { lessonId: null, eventIds: ["manual"], at: now.toISOString(), source: "manual" };
  await tx.insert(learnerFacts).values({
    id,
    ownerId,
    text: cleanText,
    category,
    status: "active",
    confidence: 1,
    evidence: [evidence],
    occurrences: 1,
    sourceLessonId: null,
    lastSeenAt: now,
    createdAt: now,
    updatedAt: now,
  });
  return id;
  });
  const refreshed = await listActiveFacts(ownerId);
  return refreshed.find((fact) => fact.id === factId) ?? null;
}

export async function updateFact(ownerId: string, factId: string, input: { text: string; category: FactCategory }): Promise<LearnerFact | null> {
  if (!ownerId || !hasDatabaseUrl()) return null;
  const cleanText = input.text.trim().replace(/\s+/g, " ");
  if (!cleanText) return null;
  await withOwnerFacts(ownerId, (tx) => tx
    .update(learnerFacts)
    .set({
      text: cleanText,
      category: input.category,
      status: "active",
      updatedAt: new Date(),
    })
    .where(and(eq(learnerFacts.ownerId, ownerId), eq(learnerFacts.id, factId))));
  const refreshed = await listActiveFacts(ownerId);
  return refreshed.find((fact) => fact.id === factId) ?? null;
}

// Apply the distiller's resolved ops. Idempotent against job re-runs: a reinforce
// is skipped if the fact already has an evidence entry for this lessonId, and an
// add is skipped if an existing fact (active OR dismissed — the dismissed
// tombstone) has the same normalized text. Semantic dedup is the distiller's job;
// this is the code-level backstop.
export async function applyExtractionResult(
  ownerId: string,
  ops: FactExtractionOp[],
): Promise<{ added: number; reinforced: number; skipped: number }> {
  if (!ownerId || !hasDatabaseUrl()) return { added: 0, reinforced: 0, skipped: ops.length };

  const plan = await withOwnerFacts(ownerId, async (tx) => {
    const planned = planFactMutations(await listAllFactsForExtraction(ownerId, tx), ops);
    await applyFactPlan(tx, ownerId, planned);
    return planned;
  });
  return { added: plan.added, reinforced: plan.reinforced, skipped: plan.skipped };
}
