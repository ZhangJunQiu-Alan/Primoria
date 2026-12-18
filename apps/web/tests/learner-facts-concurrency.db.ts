#!/usr/bin/env tsx
// Learner facts are read, planned and written by several writers (lesson
// extraction, profile intake, onboarding sync, manual add) that can now run in
// concurrent function invocations. They serialize on the learner's facts lock:
// no reinforcement is lost and no fact is added twice.
import { finish, ok, resetTestDb, seedUser, setupTestDb, skipWithoutTestDb, teardownTestDb } from "./helpers/test-db";

const NAME = "learner-facts-concurrency.db";

async function main() {
  if (skipWithoutTestDb(NAME)) return;
  const sql = await setupTestDb();
  const store = await import("../src/lib/learner-facts/store");
  const { getDb } = await import("../src/lib/db/client");

  try {
    await resetTestDb(sql);
    const ownerId = "facts_owner";
    await seedUser(sql, ownerId);
    const evidence = (lessonId: string) => ({ lessonId, eventIds: [`ev_${lessonId}`], at: new Date().toISOString(), source: "lesson" as const });

    // ── concurrent reinforcement from different lessons keeps every lesson ──
    await store.applyExtractionResult(ownerId, [{ op: "add", text: "Prefers worked examples", category: "preference", evidence: evidence("l0") }]);
    const [base] = await store.listAllFactsForExtraction(ownerId);
    for (let round = 1; round <= 8; round += 1) {
      await Promise.all([
        store.applyExtractionResult(ownerId, [{ op: "reinforce", factId: base.id, evidence: evidence(`l${round}a`) }]),
        store.applyExtractionResult(ownerId, [{ op: "reinforce", factId: base.id, evidence: evidence(`l${round}b`) }]),
      ]);
    }
    const [reinforced] = await store.listAllFactsForExtraction(ownerId);
    ok(reinforced.occurrences === 17, `every reinforcement counted (${reinforced.occurrences}/17)`);
    ok(reinforced.evidence.length === 17, `every lesson's evidence kept (${reinforced.evidence.length}/17)`);

    // ── concurrent adds of the same fact create it once ─────────────────────
    for (let round = 0; round < 8; round += 1) {
      const text = `Studies late at night ${round}`;
      await Promise.all([
        store.applyExtractionResult(ownerId, [{ op: "add", text, category: "preference", evidence: evidence(`a${round}`) }]),
        store.addManualFact(ownerId, text.toUpperCase(), "preference"),
        store.applyExtractionResult(ownerId, [{ op: "add", text: `  ${text}  `, category: "preference", evidence: evidence(`b${round}`) }]),
      ]);
      const same = (await store.listAllFactsForExtraction(ownerId)).filter((fact) => store.normalizeFactText(fact.text) === store.normalizeFactText(text));
      ok(same.length === 1, `round ${round}: one fact for three concurrent adds (${same.length})`);
    }

    // ── a writer plans only after the lock: it sees what the holder wrote ───
    {
      let release = () => {};
      let locked = () => {};
      const held = new Promise<void>((resolve) => { release = resolve; });
      const lockTaken = new Promise<void>((resolve) => { locked = resolve; });
      const holder = getDb().transaction(async (tx) => {
        await store.lockOwnerFacts(tx, ownerId);
        locked();
        await held;
        await store.applyFactPlan(tx, ownerId, store.planFactMutations([], [
          { op: "add", text: "Likes diagrams", category: "preference", evidence: evidence("holder") },
        ]));
      });
      await lockTaken;
      let settled = false;
      const waiting = store.applyExtractionResult(ownerId, [{ op: "add", text: "likes diagrams", category: "preference", evidence: evidence("waiter") }])
        .then((result) => { settled = true; return result; });
      await new Promise((resolve) => setTimeout(resolve, 300));
      ok(!settled, "a second writer waits for the facts lock");
      release();
      await holder;
      const result = await waiting;
      ok(result.added === 0 && result.skipped === 1, "the waiting writer planned from the holder's committed fact");
    }

    // Manual edits and dismissals take the same lock.
    {
      const [target] = await store.listAllFactsForExtraction(ownerId);
      let release = () => {};
      let locked = () => {};
      const held = new Promise<void>((resolve) => { release = resolve; });
      const lockTaken = new Promise<void>((resolve) => { locked = resolve; });
      const holder = getDb().transaction(async (tx) => {
        await store.lockOwnerFacts(tx, ownerId);
        locked();
        await held;
      });
      await lockTaken;
      let edited = false;
      let dismissed = false;
      const editing = store.updateFact(ownerId, target.id, { text: "Prefers short videos", category: "preference" }).then(() => { edited = true; });
      const dismissing = store.dismissFact(ownerId, "missing-fact").then(() => { dismissed = true; });
      await new Promise((resolve) => setTimeout(resolve, 300));
      ok(!edited && !dismissed, "a manual edit and a dismissal wait for the facts lock");
      release();
      await holder;
      await Promise.all([editing, dismissing]);
      ok(edited && dismissed, "they apply after it");
    }
  } finally {
    await teardownTestDb(sql);
  }
  finish(NAME);
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
