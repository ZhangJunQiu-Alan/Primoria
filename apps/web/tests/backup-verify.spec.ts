import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative, resolve } from "node:path";
import { afterEach, describe, expect, it } from "vitest";

// scripts/backup-verify.sh and pg-restore-drill.sh with gh, age, docker and
// pnpm stubbed on PATH (each call is logged), and the backup workflow's
// Encrypt step run as GitHub runs it.

const repo = resolve(__dirname, "../../..");
const MARKER = "PRIVATE_MARKER";
// The checkout under another capitalization, on a volume that ignores case
// (macOS); null where the volume tells them apart.
const swapped = repo.replace(/[^/]+$/, (name) => [...name].map((c) => (c === c.toUpperCase() ? c.toLowerCase() : c.toUpperCase())).join(""));
const caseAlias = swapped !== repo && existsSync(swapped) ? swapped : null;
const aliased = (path: string) => join(caseAlias!, relative(repo, path));

// A path outside the checkout as written, inside it on disk: a symlink into
// the checkout, then "..". (Not path.join, which would drop the "..".)
function throughSymlink() {
  const inside = scratch(repo);
  mkdirSync(join(inside, "deep"));
  const outside = scratch();
  symlinkSync(join(inside, "deep"), join(outside, "link"));
  return `${outside}/link/..`;
}

// A repository of its own with a linked worktree, outside this checkout.
function linkedWorktrees() {
  const root = scratch();
  const git = (...args: string[]) => {
    const env = { ...process.env };
    for (const name of ["GIT_DIR", "GIT_WORK_TREE", "GIT_INDEX_FILE"]) delete env[name];
    const result = spawnSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.invalid", ...args], { encoding: "utf8", env });
    expect(result.status, result.stderr).toBe(0);
  };
  git("init", "-q", join(root, "main"));
  git("-C", join(root, "main"), "commit", "-q", "--allow-empty", "-m", "start");
  git("-C", join(root, "main"), "worktree", "add", "-q", "-b", "linked", join(root, "linked"));
  for (const tree of ["main", "linked"]) mkdirSync(join(root, tree, "scratch"));
  return { main: join(root, "main", "scratch"), linked: join(root, "linked", "scratch") };
}
const roots: string[] = [];

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function scratch(parent = tmpdir()) {
  const root = mkdtempSync(join(parent, "primoria-verify-test-"));
  roots.push(root);
  return root;
}

function stub(bin: string, name: string, body: string) {
  writeFileSync(join(bin, name), `#!/usr/bin/env bash\necho "${name} $*" >> "$STUB_LOG"\n${body}\n`);
  chmodSync(join(bin, name), 0o755);
}

const sha = (data: Buffer | string) => createHash("sha256").update(data).digest("hex");
const bytesOf = (path: string) => Buffer.from(`bytes of ${path}`);

// A backup run's artifact: an archive the age stub "decrypts" by copying.
function artifact(root: string, referenced: { path: string; size: number | null }[], copied: string[]) {
  const content = join(root, "content");
  mkdirSync(join(content, "db"), { recursive: true });
  writeFileSync(join(content, "db/primoria-test.dump"), "dump bytes");
  writeFileSync(join(content, "db/primoria-test.dump.sha256"), `${sha("dump bytes")}  primoria-test.dump\n`);
  const objects = copied.map((path) => {
    const body = bytesOf(path);
    mkdirSync(dirname(join(content, "media/objects", path)), { recursive: true });
    writeFileSync(join(content, "media/objects", path), body);
    return { path, size: body.length, sha256: sha(body) };
  });
  writeFileSync(join(content, "media/manifest.json"), JSON.stringify({ bucket: "lesson-media", objects }));
  const archive = join(root, "primoria-backup-1.tar.age");
  expect(spawnSync("tar", ["-C", content, "-cf", archive, "db", "media"]).status).toBe(0);
  writeFileSync(join(root, "referenced.json"), JSON.stringify(referenced));
  return archive;
}

function verify(env: Record<string, string>, archive = "/nonexistent") {
  const root = scratch();
  const bin = join(root, "bin");
  mkdirSync(bin);
  const log = join(root, "calls.log");
  writeFileSync(log, "");
  writeFileSync(join(root, "identity.txt"), "AGE-SECRET-KEY-TEST\n");
  stub(bin, "gh", `dir="\${@: -1}"; mkdir -p "$dir"; cp "${archive}" "$dir/"`);
  stub(bin, "age", `cat "\${@: -1}"`);
  stub(bin, "pnpm", "exit 0");
  stub(bin, "docker", `case " $* " in
  *" port "*) echo "127.0.0.1:5432" ;;
  *json_agg*) cat "${join(dirname(archive), "referenced.json")}" ;;
  *"count(*)"*) echo 1 ;;
esac`);
  const result = spawnSync("bash", [join(repo, "scripts/backup-verify.sh"), "123", join(root, "identity.txt")], {
    encoding: "utf8",
    env: { ...process.env, PATH: `${bin}:${process.env.PATH}`, STUB_LOG: log, PRIMORIA_BACKUP_ENV_FILE: "/dev/null", PRIMORIA_BACKUP_KEEP_DIR: "", ...env },
    timeout: 60_000,
  });
  return { ...result, calls: readFileSync(log, "utf8") };
}

describe("the backup verifier", () => {
  it("checks the dump, the media and that the media covers what the dump points to", () => {
    const archive = artifact(scratch(), [{ path: "lesson-images/a.png", size: bytesOf("lesson-images/a.png").length }, { path: "lesson-images/b.png", size: null }], ["lesson-images/a.png", "lesson-images/b.png"]);
    const result = verify({}, archive);
    expect(result.status, result.stderr).toBe(0);
    expect(result.stdout).toContain('{"dump":"checksum ok","media":2}');
    expect(result.stdout).toContain('"mediaReferenced":1');
    expect(result.stdout).toContain('{"media":"covers the dump","referenced":2}');
    expect(result.calls).toMatch(/^gh run download 123 -n primoria-backup-123 -D /m);
  });

  it("fails when an object the dump points to is not in the backup", () => {
    const archive = artifact(scratch(), [{ path: "lesson-images/a.png", size: null }, { path: `lesson-images/${MARKER}.png`, size: null }], ["lesson-images/a.png"]);
    const result = verify({}, archive);
    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain("1 of 2 media objects the dump points to are not in the backup");
    expect(result.stdout).not.toContain("covers the dump");
  });

  it("fails when an object differs in size from the row that points to it", () => {
    const archive = artifact(scratch(), [{ path: "lesson-images/a.png", size: bytesOf("lesson-images/a.png").length + 100 }], ["lesson-images/a.png"]);
    const result = verify({}, archive);
    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain("1 of 1 media objects differ in size from the rows that point to them");
    expect(result.stdout).not.toContain("covers the dump");
  });

  it("refuses a temporary directory inside the checkout before downloading anything", () => {
    const inside = scratch(repo);
    const result = verify({ TMPDIR: inside });
    expect(result.status).toBe(1);
    expect(JSON.parse(result.stderr.trim())).toEqual({ status: "failed", reason: "temp_dir_inside_repository" });
    expect(result.calls).toBe("");
    expect(readdirSync(inside)).toEqual([]);
  });

  it.skipIf(!caseAlias)("refuses the checkout under another capitalization", () => {
    const inside = scratch(repo);
    const viaTmp = verify({ TMPDIR: aliased(inside) });
    expect(viaTmp.status).toBe(1);
    expect(JSON.parse(viaTmp.stderr.trim())).toEqual({ status: "failed", reason: "temp_dir_inside_repository" });
    expect(viaTmp.calls).toBe("");
    expect(readdirSync(inside)).toEqual([]);
    const viaKeep = verify({ PRIMORIA_BACKUP_KEEP_DIR: join(aliased(inside), "keep") });
    expect(viaKeep.status).toBe(1);
    expect(JSON.parse(viaKeep.stderr.trim())).toEqual({ status: "failed", reason: "keep_dir_inside_repository" });
    expect(viaKeep.calls).toBe("");
  });

  it("refuses a directory inside any Git working tree, a linked worktree too", () => {
    const trees = linkedWorktrees();
    for (const tree of [trees.main, trees.linked]) {
      const viaTmp = verify({ TMPDIR: tree });
      expect(JSON.parse(viaTmp.stderr.trim())).toEqual({ status: "failed", reason: "temp_dir_inside_repository" });
      const viaKeep = verify({ PRIMORIA_BACKUP_KEEP_DIR: join(tree, "keep") });
      expect(JSON.parse(viaKeep.stderr.trim())).toEqual({ status: "failed", reason: "keep_dir_inside_repository" });
      expect(viaTmp.calls + viaKeep.calls).toBe("");
      expect(readdirSync(tree)).toEqual(["keep"]);
    }
  });

  it("refuses a temporary directory inside the checkout before downloading, a kept directory or not", () => {
    const result = verify({ PRIMORIA_BACKUP_KEEP_DIR: join(scratch(), "keep"), TMPDIR: scratch(repo) });
    expect(result.status).toBe(1);
    expect(JSON.parse(result.stderr.trim())).toEqual({ status: "failed", reason: "temp_dir_inside_repository" });
    expect(result.calls).toBe("");
  });

  it("refuses a temporary or kept directory inside the checkout on disk, though not as written", () => {
    for (const env of [
      { TMPDIR: throughSymlink() },
      { TMPDIR: throughSymlink(), PRIMORIA_BACKUP_KEEP_DIR: join(scratch(), "keep") },
    ]) {
      const result = verify(env);
      expect(result.status).toBe(1);
      expect(JSON.parse(result.stderr.trim())).toEqual({ status: "failed", reason: "temp_dir_inside_repository" });
      expect(result.calls).toBe("");
    }
    const kept = verify({ PRIMORIA_BACKUP_KEEP_DIR: throughSymlink() });
    expect(JSON.parse(kept.stderr.trim())).toEqual({ status: "failed", reason: "keep_dir_inside_repository" });
    expect(kept.calls).toBe("");
  });

  it("refuses a kept directory inside the checkout before downloading anything", () => {
    const result = verify({ PRIMORIA_BACKUP_KEEP_DIR: join(scratch(repo), "keep") });
    expect(result.status).toBe(1);
    expect(JSON.parse(result.stderr.trim())).toEqual({ status: "failed", reason: "keep_dir_inside_repository" });
    expect(result.calls).toBe("");
  });
});

describe("the restore drill", () => {
  for (const [how, place] of [
    ["", () => scratch(repo)],
    [" under another capitalization", () => aliased(scratch(repo))],
    [" (a linked worktree)", () => linkedWorktrees().linked],
    [" on disk, though not as written", throughSymlink],
  ] as const) {
    it.skipIf(how === " under another capitalization" && !caseAlias)(`refuses a temporary directory inside the checkout${how} before copying the dump`, () => {
      const root = scratch();
      const inside = place();
      const log = join(root, "calls.log");
      writeFileSync(log, "");
      mkdirSync(join(root, "bin"));
      stub(join(root, "bin"), "docker", "exit 0");
      writeFileSync(join(root, "primoria-test.dump"), "dump bytes");
      const before = readdirSync(inside);
      const result = spawnSync("bash", [join(repo, "scripts/pg-restore-drill.sh")], {
        encoding: "utf8",
        env: { ...process.env, PATH: `${join(root, "bin")}:${process.env.PATH}`, STUB_LOG: log, TMPDIR: inside, PRIMORIA_BACKUP_ENV_FILE: "/dev/null", PRIMORIA_RESTORE_DUMP: join(root, "primoria-test.dump") },
      });
      expect(result.status).toBe(1);
      expect(JSON.parse(result.stderr.trim())).toEqual({ status: "failed", reason: "temp_dir_inside_repository" });
      expect(readFileSync(log, "utf8")).toBe("");
      expect(readdirSync(inside)).toEqual(before);
    });
  }
});

// The workflow's Encrypt step, as GitHub runs a bash step.
function encrypt(tarBody: string | null, ageBody: string) {
  const workflow = readFileSync(join(repo, ".github/workflows/backup.yml"), "utf8");
  const step = /^ {6}- name: Encrypt\n {8}run: \|\n((?: {10}.*\n)+)/m.exec(workflow);
  expect(step).not.toBeNull();
  const script = step![1]!.replace(/^ {10}/gm, "");
  const root = scratch();
  const bin = join(root, "bin");
  mkdirSync(bin);
  mkdirSync(join(root, "runner/backup/db"), { recursive: true });
  mkdirSync(join(root, "runner/backup/media/objects/lesson-images"), { recursive: true });
  writeFileSync(join(root, "runner/backup/db/primoria-test.dump"), "dump bytes");
  writeFileSync(join(root, `runner/backup/media/objects/lesson-images/${MARKER}.png`), "image");
  writeFileSync(join(root, "calls.log"), "");
  if (tarBody !== null) stub(bin, "tar", tarBody);
  stub(bin, "age", ageBody);
  const result = spawnSync("bash", ["--noprofile", "--norc", "-eo", "pipefail", "-c", script], {
    encoding: "utf8",
    env: { ...process.env, PATH: `${bin}:${process.env.PATH}`, STUB_LOG: join(root, "calls.log"), RUNNER_TEMP: join(root, "runner"), BACKUP_AGE_RECIPIENT: "age1test" },
  });
  const out = join(root, "runner/out");
  return { ...result, archives: existsSync(out) ? readdirSync(out) : [], runner: join(root, "runner") };
}

const AGE_COPIES = `out="$4"; cat > "$out"`;

describe("the backup workflow's Encrypt step", () => {
  it("archives and encrypts the backup, then removes the plaintext", () => {
    const result = encrypt(null, AGE_COPIES);
    expect(result.status, result.stderr).toBe(0);
    expect(result.archives).toHaveLength(1);
    expect(result.archives[0]).toMatch(/^primoria-backup-\d{8}-\d{6}\.tar\.age$/);
    expect(existsSync(join(result.runner, "backup"))).toBe(false);
  });

  it("fails without a partial archive or a private path in the log when tar fails", () => {
    const result = encrypt(`echo "tar: media/objects/lesson-images/${MARKER}.png: Cannot stat: No such file or directory" >&2; echo partial; exit 2`, AGE_COPIES);
    expect(result.status).toBe(1);
    expect(result.stdout + result.stderr).toContain("::error::Backup archive creation or encryption failed");
    expect(result.stdout + result.stderr).not.toContain(MARKER);
    expect(result.archives).toEqual([]);
    expect(readFileSync(join(result.runner, "backup-tar.stderr"), "utf8")).toContain(MARKER);
  });

  it("fails without a partial archive when encryption fails", () => {
    const result = encrypt(null, `out="$4"; head -c 10 > "$out"; exit 1`);
    expect(result.status).toBe(1);
    expect(result.stdout + result.stderr).toContain("::error::Backup archive creation or encryption failed");
    expect(result.archives).toEqual([]);
  });
});
