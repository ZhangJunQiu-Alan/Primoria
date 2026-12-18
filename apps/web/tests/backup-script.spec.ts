import { chmodSync, mkdtempSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { spawnSync } from "node:child_process";
import { describe, expect, it } from "vitest";

const repoRoot = resolve(process.cwd(), "../..");
const script = resolve(repoRoot, "scripts/pg-backup.sh");

function runBackup(
  failUpload = false,
  databaseUrl = "postgresql://primoria_migrator:pw@db.example.test:5432/postgres",
  extraEnv: Record<string, string> = {},
) {
  const root = mkdtempSync(join(tmpdir(), "primoria-backup-test-"));
  const bin = join(root, "bin");
  const backupDir = join(root, "backups");
  spawnSync("mkdir", ["-p", bin, backupDir]);
  const fakeDocker = join(bin, "docker");
  writeFileSync(fakeDocker, `#!/usr/bin/env bash
set -eu
if [[ " $* " == *"pg_dump"* ]]; then printf '%s\n' "$*" > "$PRIMORIA_BACKUP_DIR/../dump-args"; printf 'fake-custom-dump'; exit 0; fi
if [[ "${failUpload ? "1" : "0"}" == "1" && " $* " == *" s3 cp /backups/"* ]]; then exit 42; fi
if [[ " $* " == *".sha256 - --only-show-errors"* ]]; then cat "$PRIMORIA_BACKUP_DIR"/*.sha256; exit 0; fi
exit 0
`);
  chmodSync(fakeDocker, 0o755);
  const result = spawnSync("bash", [script], {
    encoding: "utf8",
    env: {
      ...process.env,
      PATH: `${bin}:${process.env.PATH}`,
      PRIMORIA_BACKUP_DIR: backupDir,
      // Never read a real credentials file.
      PRIMORIA_BACKUP_ENV_FILE: join(root, "missing.env"),
      BACKUP_DATABASE_URL: databaseUrl,
      COS_ENDPOINT_URL: "https://cos.example.test",
      COS_REGION: "ap-test",
      COS_BUCKET: "backup-test",
      COS_ACCESS_KEY_ID: "test-id",
      COS_SECRET_ACCESS_KEY: "test-key",
      ...extraEnv,
    },
  });
  return { root, backupDir, result };
}

describe("off-site backup script", () => {
  it("writes a custom dump and checksum only after remote verification", () => {
    const { backupDir, result } = runBackup();
    expect(result.status).toBe(0);
    expect(result.stdout).toContain('"status":"ok"');
    const names = readdirSync(backupDir);
    expect(names.some((name) => name.endsWith(".dump"))).toBe(true);
    const checksum = names.find((name) => name.endsWith(".sha256"));
    expect(checksum && readFileSync(join(backupDir, checksum), "utf8")).toContain("primoria-");
  });

  it("dumps only the application schemas, in custom format", () => {
    const { root, result } = runBackup();
    expect(result.status).toBe(0);
    const args = readFileSync(join(root, "dump-args"), "utf8");
    expect(args).toContain("--format=custom");
    expect(args).toContain("--schema=public --schema=agent_runtime --schema=drizzle --extension=vector");
  });

  it("verifies the server against Supabase's CA inside the container", () => {
    const { root, result } = runBackup(false, "postgresql://primoria_migrator:pw@pooler.example.test:5432/postgres?sslmode=verify-full");
    expect(result.status).toBe(0);
    const args = readFileSync(join(root, "dump-args"), "utf8");
    expect(args).toContain("PGSSLROOTCERT=/certs/root.crt");
    expect(args).toContain(`${resolve(repoRoot, "docker/certs/supabase-prod-ca-2021.crt")}:/certs/root.crt:ro`);
    expect(args).toContain("PGSSLMODE=verify-full");
  });

  it("refuses to run without the CA it verifies against", () => {
    const { result } = runBackup(false, undefined, { PRIMORIA_DB_CA_FILE: "/nonexistent/ca.crt" });
    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain("database_ca_missing");
  });

  it("keeps a local-only backup without upload credentials", () => {
    const { backupDir, result } = runBackup(false, undefined, {
      PRIMORIA_BACKUP_LOCAL_ONLY: "1",
      COS_ENDPOINT_URL: "",
      COS_BUCKET: "",
    });
    expect(result.status).toBe(0);
    expect(result.stdout).toContain('"remote":null');
    expect(readdirSync(backupDir).some((name) => name.endsWith(".dump"))).toBe(true);
  });

  it("refuses the transaction pooler, which cannot serve pg_dump", () => {
    const { backupDir, result } = runBackup(false, "postgresql://primoria_migrator:pw@pooler.example.test:6543/postgres");
    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain("transaction_pooler_url");
    expect(readdirSync(backupDir).length).toBe(0);
  });

  it("returns failure and preserves the local dump when upload fails", () => {
    const { backupDir, result } = runBackup(true);
    expect(result.status).not.toBe(0);
    expect(readdirSync(backupDir).some((name) => name.endsWith(".dump"))).toBe(true);
  });
});
