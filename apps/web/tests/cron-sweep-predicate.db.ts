#!/usr/bin/env tsx
// The Supabase Cron tick only calls the sweep when jobs_need_sweep() says
// so. Besides stuck jobs, that includes finished tutor runs whose checkpoints
// and image data were not released as they ended.
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { finish, ok, resetTestDb, setupTestDb, skipWithoutTestDb, teardownTestDb } from "./helpers/test-db";

const NAME = "cron-sweep-predicate.db";

async function main() {
  if (skipWithoutTestDb(NAME)) return;
  const sql = await setupTestDb();
  try {
    await resetTestDb(sql);
    // Only the predicate: the tick itself needs pg_cron, pg_net and Vault.
    const file = readFileSync(resolve(process.cwd(), "../../supabase/cron/primoria-jobs-tick.sql"), "utf8");
    const start = file.indexOf("create or replace function primoria_ops.jobs_need_sweep()");
    const end = file.indexOf("$$;", file.indexOf("as $$", start)) + 3;
    ok(start >= 0 && end > start, "the predicate is found in the cron SQL");
    await sql.unsafe("create schema if not exists primoria_ops");
    await sql.unsafe(file.slice(start, end));
    const needSweep = async () => (await sql`select primoria_ops.jobs_need_sweep() as need`)[0].need as boolean;

    await sql`delete from agent_runtime.runs`;
    ok((await needSweep()) === false, "nothing to do: no sweep");

    const input = { threadId: "t", runId: "r", messages: [], tools: [], context: [], state: {}, forwardedProps: {} };
    await sql`
      insert into agent_runtime.runs (id, thread_id, owner_id, input, input_hash, max_attempts, status, completed_at)
      values ('run_recent', 't', 'o', ${sql.json(input)}, 'h1', 2, 'completed', now())
    `;
    ok((await needSweep()) === false, "a run that just ended is released by its own executor first");

    await sql`
      insert into agent_runtime.runs (id, thread_id, owner_id, input, input_hash, max_attempts, status, completed_at)
      values ('run_left', 't', 'o', ${sql.json(input)}, 'h2', 2, 'completed', now() - interval '5 minutes')
    `;
    ok((await needSweep()) === true, "a finished run left unreleased asks for a sweep");

    await sql`update agent_runtime.runs set released_at = now()`;
    ok((await needSweep()) === false, "released runs need nothing");
  } finally {
    await teardownTestDb(sql);
  }
  finish(NAME);
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
