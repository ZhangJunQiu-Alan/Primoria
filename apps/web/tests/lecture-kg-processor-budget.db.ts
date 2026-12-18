#!/usr/bin/env tsx
// The lecture KG processor runs inside a job slice: its graph and ordering
// calls end with the slice (time up or lease lost), never on their own longer
// timeouts, and an optional ordering failure never hides a stop.
import { finish, ok, resetTestDb, seedUser, setupTestDb, skipWithoutTestDb, teardownTestDb } from "./helpers/test-db";

const NAME = "lecture-kg-processor-budget.db";

async function main() {
  if (skipWithoutTestDb(NAME)) return;
  const sql = await setupTestDb();
  const lectureKg = await import("../src/lib/materials/lecture-kg-jobs");
  const { processLectureKgJob } = await import("../src/lib/materials/lecture-kg-processor");
  const { BudgetExhaustedError, createExecutionBudget, isBudgetStop, runWithBudget } = await import("../src/lib/runtime/budget");
  const { getDb } = await import("../src/lib/db/client");

  try {
    await resetTestDb(sql);
    const ownerId = "kg_budget_owner";
    const folderId = "fold_budget";
    await seedUser(sql, ownerId);
    await sql`insert into material_folders (id, owner_id, name, kind, created_at, updated_at)
              values (${folderId}, ${ownerId}, 'Physics', 'subject', now(), now())`;
    for (const [index, materialId] of ["mat_first", "mat_second"].entries()) {
      await sql`insert into learning_materials (id, owner_id, title, file_name, mime_type, byte_length, content_sha256, char_count, chunk_count, folder_id, role, position, order_source)
                values (${materialId}, ${ownerId}, ${materialId}, ${`${materialId}.md`}, 'text/markdown', 40, ${`sha_${materialId}`}, 40, 1, ${folderId}, 'lecture', ${index}, 'upload')`;
      await sql`insert into learning_material_chunks (material_id, ordinal, owner_id, text, char_count)
                values (${materialId}, 0, ${ownerId}, 'Newton''s second law relates force and acceleration.', 52)`;
    }
    await lectureKg.enqueueLectureKgJob(getDb(), { ownerId, materialId: "mat_second", folderId });
    const claim = await lectureKg.claimNextLectureKgJob({ workerId: "kg_budget_worker" });
    ok(claim?.job.materialId === "mat_second", "the lecture is claimed");

    let graphSignal: AbortSignal | undefined;
    let orderCalls = 0;
    const budget = createExecutionBudget({ softMs: 6_000, hardMs: 6_000 });
    const startedAt = Date.now();
    const outcome = await runWithBudget(budget, () => processLectureKgJob(claim!, {
      invokeGraph: ({ signal }) => {
        graphSignal = signal;
        // A model that would answer long after the slice: only the signal ends it.
        return new Promise<string>((_, reject) => signal?.addEventListener("abort", () => reject(signal.reason), { once: true }));
      },
      invokeOrder: async () => {
        orderCalls += 1;
        return "0";
      },
    })).then(() => null, (error: unknown) => error);
    budget.dispose();

    ok(graphSignal?.aborted === true, "the graph call was stopped by the slice");
    ok(Date.now() - startedAt < 15_000, "the graph call ended with the slice, not its own timeout");
    ok(isBudgetStop(outcome), `the processor reports a budget stop (got ${outcome instanceof Error ? outcome.name : String(outcome)})`);
    ok(orderCalls === 0, "ordering never starts after the slice ended");
    const [subgraph] = await sql`select count(*)::int as n from material_subgraphs where material_id = 'mat_second'`;
    ok(subgraph.n === 0, "nothing was published");

    // Ordering is optional, but a stop during it is not an ordering failure:
    // the job stops instead of publishing without the slice's time.
    const second = createExecutionBudget({ softMs: 60_000, hardMs: 60_000 });
    let orderSignal: AbortSignal | undefined;
    const stopped = await runWithBudget(second, () => processLectureKgJob(claim!, {
      invokeGraph: async () => JSON.stringify({
        title: "Mechanics",
        subject: "Physics",
        topics: ["Kinematics", "Dynamics", "Energy"].map((name) => ({
          name,
          concepts: ["Definition", "Law", "Application"].map((concept) => ({ name: `${name} ${concept}`, sources: ["S1"] })),
        })),
      }),
      invokeOrder: async ({ signal }) => {
        orderSignal = signal;
        throw new BudgetExhaustedError();
      },
    })).then(() => null, (error: unknown) => error);
    second.dispose();
    ok(orderSignal instanceof AbortSignal, "the ordering call gets the slice's signal");
    ok(isBudgetStop(stopped), `a stop during ordering stops the job (got ${stopped instanceof Error ? stopped.message : String(stopped)})`);
    const [afterOrder] = await sql`select count(*)::int as n from material_subgraphs where material_id = 'mat_second'`;
    ok(afterOrder.n === 0, "nothing was published after the stop");

    // A manual reorder while the model runs wins over the AI's position.
    const folders = await import("../src/lib/materials/folders");
    const graph = JSON.stringify({
      title: "Mechanics",
      subject: "Physics",
      topics: ["Kinematics", "Dynamics", "Energy"].map((name) => ({
        name,
        concepts: ["Definition", "Law", "Application"].map((concept) => ({ name: `${name} ${concept}`, sources: ["S1"] })),
      })),
    });
    const third = createExecutionBudget({ softMs: 60_000, hardMs: 60_000 });
    const published = await runWithBudget(third, () => processLectureKgJob(claim!, {
      invokeGraph: async () => graph,
      invokeOrder: async () => {
        await folders.reorderFolder(ownerId, folderId, ["mat_second", "mat_first"]);
        return "1";
      },
    }));
    third.dispose();
    ok(published.status === "ready", "the lecture is published");
    ok(published.reordered === false, "the AI position is not applied");
    const [order] = await sql`select position, order_source from learning_materials where id = 'mat_second'`;
    ok(order.order_source === "manual" && Number(order.position) === 1, `the learner's order stays (got ${order.order_source} ${order.position})`);
  } finally {
    await teardownTestDb(sql);
  }
  finish(NAME);
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
