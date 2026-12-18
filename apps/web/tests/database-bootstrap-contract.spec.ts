import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";

const repoRoot = resolve(process.cwd(), "../..");
const readRepoFile = (path: string) => readFileSync(resolve(repoRoot, path), "utf8");

describe("database bootstrap and Vercel deployment contract", () => {
  it("has one deployment bootstrap and no executable Supabase baseline", () => {
    const rootPackage = JSON.parse(readRepoFile("package.json")) as { scripts: Record<string, string> };
    const webPackage = JSON.parse(readRepoFile("apps/web/package.json")) as { scripts: Record<string, string> };

    expect(rootPackage.scripts["db:bootstrap"]).toContain("with-database-env.mjs migration");
    expect(rootPackage.scripts["db:bootstrap:schemas"]).toContain("@primoria/web db:bootstrap");
    expect(rootPackage.scripts["db:bootstrap:schemas"]).toContain("@primoria/agent db:migrate");
    expect(webPackage.scripts["db:bootstrap"]).toBe("tsx scripts/bootstrap-database.ts");
    expect(webPackage.scripts["db:migrate:auth"]).toBeUndefined();
    expect(webPackage.scripts["db:migrate:courses"]).toBeUndefined();
    expect(existsSync(resolve(repoRoot, "supabase/migrations"))).toBe(false);
  });

  it("runs KG migrations before App migrations", () => {
    const bootstrap = readRepoFile("apps/web/scripts/bootstrap-database.ts");
    expect(bootstrap.indexOf("runKnowledgeGraphMigrations()")).toBeLessThan(bootstrap.indexOf("runMigrations()"));
  });

  it("keeps external embedding calls outside bootstrap and initializes every graph", () => {
    const webPackage = JSON.parse(readRepoFile("apps/web/package.json")) as { scripts: Record<string, string> };
    const bootstrap = readRepoFile("apps/web/scripts/bootstrap-database.ts");

    expect(bootstrap).not.toContain("seed-kg");
    expect(webPackage.scripts["db:initialize:kg"]).toContain("db:seed:kg-all");
    expect(webPackage.scripts["db:initialize:kg"]).toContain("db:seed:kg-embeddings all");
  });

  it("documents the production providers and the reset-email settings for Vercel", () => {
    const env = readRepoFile(".env.vercel.example");
    expect(env).toContain("OPENAI_MODEL=deepseek-v4-pro");
    expect(env).toContain("AI_MODEL_TUTOR=deepseek-flash");
    expect(env).toContain("AI_MODEL_FAST=deepseek-flash");
    expect(env).toContain("KG_EMBEDDING_PROVIDER=minimax");
    expect(env).toContain("AUTH_RATE_LIMIT_CLIENT_IP_HEADER=x-forwarded-for");
    expect(env).toMatch(/^DATABASE_URL=.*:6543\//m);
    expect(env).toContain("PRIMORIA_INTERNAL_SECRET=");
    expect(env).toContain("CRON_SECRET=");
    for (const variable of [
      "TENCENT_SES_REGION", "TENCENT_SES_ENDPOINT", "TENCENT_SES_FROM_EMAIL",
      "TENCENT_SES_PASSWORD_RESET_TEMPLATE_ID", "TENCENT_SES_PASSWORD_RESET_SUBJECT",
    ]) {
      expect(env).toContain(`${variable}=`);
    }
  });

  it("runs functions in Singapore with the daily job sweep", () => {
    const vercel = JSON.parse(readRepoFile("apps/web/vercel.json")) as { regions: string[]; crons: { path: string; schedule: string }[] };
    expect(vercel.regions).toEqual(["sin1"]);
    expect(vercel.crons).toEqual([{ path: "/api/internal/jobs/sweep", schedule: expect.stringMatching(/^\S+ \S+ \* \* \*$/) }]);
  });

  it("keeps the backup script repository-relative and verified", () => {
    const backup = readRepoFile("scripts/pg-backup.sh");
    expect(backup).toContain('REPO_DIR="$(cd "$(dirname "$0")/.." && pwd)"');
    expect(backup).toContain("--format=custom");
    expect(backup).toContain("sha256sum");
    expect(backup).toContain("--sse");
  });
});
