#!/usr/bin/env node
// Install the Supabase Cron safety net (supabase/cron/primoria-jobs-tick.sql)
// and its Vault secrets on a hosted Supabase project, via the Management API
// (runs as the `postgres` role, which owns pg_cron/pg_net/Vault).
//
//   SUPABASE_ACCESS_TOKEN=... SUPABASE_PROJECT_REF=... \
//   PRIMORIA_APP_BASE_URL=https://... PRIMORIA_INTERNAL_SECRET=... \
//   node scripts/setup-supabase-cron.mjs
//
// Secret values are sent only inside the API request body and never printed.
import { randomBytes } from "node:crypto";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

function required(name) {
  const value = process.env[name]?.trim();
  if (!value) {
    console.error(`[setup-supabase-cron] ${name} is required`);
    process.exit(1);
  }
  return value;
}

const token = required("SUPABASE_ACCESS_TOKEN");
const ref = required("SUPABASE_PROJECT_REF");
const baseUrl = required("PRIMORIA_APP_BASE_URL").replace(/\/$/, "");
const secret = required("PRIMORIA_INTERNAL_SECRET");
if (!/^https:\/\//.test(baseUrl)) {
  console.error("[setup-supabase-cron] PRIMORIA_APP_BASE_URL must be an https URL");
  process.exit(1);
}
if (secret.length < 32) {
  console.error("[setup-supabase-cron] PRIMORIA_INTERNAL_SECRET must be at least 32 characters");
  process.exit(1);
}

/** Dollar-quote a value with a random tag so no input can close the literal. */
function literal(value) {
  const tag = `v${randomBytes(8).toString("hex")}`;
  return `$${tag}$${value}$${tag}$`;
}

async function query(sql, label, { sensitive = false } = {}) {
  const response = await fetch(`https://api.supabase.com/v1/projects/${encodeURIComponent(ref)}/database/query`, {
    method: "POST",
    headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
    body: JSON.stringify({ query: sql }),
    signal: AbortSignal.timeout(60_000),
  });
  if (!response.ok) {
    // An error body can echo the SQL; never print it for statements that
    // carry a secret.
    const detail = sensitive ? "(details withheld: statement contains a secret)" : (await response.text().catch(() => "")).slice(0, 300);
    throw new Error(`${label} failed: HTTP ${response.status} ${detail}`);
  }
  return response.json();
}

function upsertSecretSql(name, value) {
  // The block body is itself dollar-quoted with a random tag, so a value that
  // ends in "$" cannot form a closing "$$".
  const body = `b${randomBytes(8).toString("hex")}`;
  return `
    do $${body}$
    declare existing uuid;
    begin
      select id into existing from vault.secrets where name = ${literal(name)};
      if existing is null then
        perform vault.create_secret(${literal(value)}, ${literal(name)});
      else
        perform vault.update_secret(existing, ${literal(value)});
      end if;
    end $${body}$;`;
}

const tickSql = await readFile(path.join(root, "supabase/cron/primoria-jobs-tick.sql"), "utf8");
await query(tickSql, "install cron functions");
await query(upsertSecretSql("primoria_app_base_url", baseUrl), "store app URL");
await query(upsertSecretSql("primoria_internal_secret", secret), "store internal secret", { sensitive: true });
const jobs = await query(
  "select jobname, schedule, active from cron.job where jobname like 'primoria-%' order by jobname",
  "list cron jobs",
);
console.log("[setup-supabase-cron] installed:", JSON.stringify(jobs));

// The check runs as the function owner: prove it can read every job table now,
// not on the first silent cron failure.
const [check] = await query("select primoria_ops.jobs_need_sweep() as need_sweep", "verify job tables are readable");
console.log("[setup-supabase-cron] jobs_need_sweep() =", JSON.stringify(check?.need_sweep ?? null));
