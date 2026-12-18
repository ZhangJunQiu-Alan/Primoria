import { sql } from "drizzle-orm";

import { getDb, type DbOrTx } from "../db/client";

/** Run a claim inside a transaction that holds a queue-wide advisory lock.
 * Claims of one queue then happen one after another, and each claim statement
 * starts after the previous claim committed, so a rule such as "one running
 * job per folder" (a NOT EXISTS over running rows) sees every earlier claim.
 * Without it two concurrent claims judge the rule against the same snapshot. */
export function withClaimLock<T>(queue: string, claim: (tx: DbOrTx) => Promise<T>): Promise<T> {
  return getDb().transaction(async (tx) => {
    await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended(${`primoria:claim:${queue}`}, 0))`);
    return claim(tx);
  });
}
