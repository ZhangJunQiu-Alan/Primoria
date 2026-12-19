import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { chmod, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { createServer, type Server } from "node:http";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, describe, expect, it } from "vitest";

// scripts/backup-media.mjs against a stand-in for the Storage API. Its output
// reaches a public workflow log.

const repo = resolve(__dirname, "../../..");
const script = join(repo, "scripts/backup-media.mjs");
const SECRET = "PRIVATEMARKER";

type Bucket = Map<string, Buffer>;
type Hooks = { onList?: (call: number) => void; status?: (path: string) => number | null; listBody?: () => string; unlisted?: Set<string> };

let server: Server | null = null;
let dir: string | null = null;

async function serve(bucket: Bucket, hooks: Hooks = {}) {
  let lists = 0;
  server = createServer((req, res) => {
    const url = new URL(req.url ?? "/", "http://x");
    if (req.method === "POST" && url.pathname === "/storage/v1/object/list/lesson-media") {
      let raw = "";
      req.on("data", (chunk) => { raw += chunk; });
      req.on("end", () => {
        hooks.onList?.(lists++);
        if (hooks.listBody) return void res.end(hooks.listBody());
        const { prefix, limit, offset } = JSON.parse(raw) as { prefix: string; limit: number; offset: number };
        const level = new Map<string, { name: string; id: string | null; metadata?: { size: number } }>();
        for (const [path, body] of bucket) {
          if (hooks.unlisted?.has(path)) continue;
          if (prefix && !path.startsWith(`${prefix}/`)) continue;
          const rest = prefix ? path.slice(prefix.length + 1) : path;
          const [head, ...tail] = rest.split("/");
          level.set(head!, tail.length ? { name: head!, id: null } : { name: head!, id: "x", metadata: { size: body.length } });
        }
        const page = [...level.values()].sort((a, b) => a.name.localeCompare(b.name)).slice(offset, offset + limit);
        res.setHeader("Content-Type", "application/json");
        res.end(JSON.stringify(page));
      });
      return;
    }
    const prefix = "/storage/v1/object/lesson-media/";
    if (req.method === "GET" && url.pathname.startsWith(prefix)) {
      const path = url.pathname.slice(prefix.length).split("/").map(decodeURIComponent).join("/");
      const status = hooks.status?.(path) ?? null;
      const body = bucket.get(path);
      if (status) {
        res.statusCode = status;
        return void res.end(`error for ${path}`);
      }
      if (!body) {
        res.statusCode = 404;
        return void res.end("not found");
      }
      return void res.end(body);
    }
    res.statusCode = 400;
    res.end();
  });
  await new Promise<void>((done) => server!.listen(0, "127.0.0.1", done));
  const address = server.address() as { port: number };
  return `http://127.0.0.1:${address.port}`;
}

type Referenced = { path: string; size: number | null }[] | string;

async function backup(url: string, page = 1000, referenced?: Referenced) {
  dir ??= await mkdtemp(join(tmpdir(), "backup-media-"));
  const out = join(dir, `media-${Math.random().toString(36).slice(2)}`);
  const env: NodeJS.ProcessEnv = { ...process.env, SUPABASE_URL: url, SUPABASE_SECRET_KEY: "sb_secret_test", PRIMORIA_MEDIA_LIST_PAGE: String(page) };
  delete env.PRIMORIA_MEDIA_REFERENCED;
  if (referenced !== undefined) {
    env.PRIMORIA_MEDIA_REFERENCED = join(dir, "referenced.json");
    await writeFile(env.PRIMORIA_MEDIA_REFERENCED, typeof referenced === "string" ? referenced : JSON.stringify(referenced));
  }
  return await new Promise<{ code: number; stdout: string; stderr: string; out: string }>((done) => {
    execFile(process.execPath, [script, out], {
      env,
      timeout: 60_000,
    }, (error, stdout, stderr) => done({ code: error ? (typeof error.code === "number" ? error.code : 1) : 0, stdout, stderr, out }));
  });
}

afterEach(async () => {
  await new Promise<void>((done) => (server ? server.close(() => done()) : done()));
  server = null;
  if (dir) await rm(dir, { recursive: true, force: true });
  dir = null;
});

const image = (n: number) => Buffer.from(`image ${n}`);
const manifestPaths = async (out: string) =>
  (JSON.parse(await readFile(join(out, "manifest.json"), "utf8")) as { objects: { path: string }[] }).objects.map((object) => object.path);

// 21 objects, pages of 10: m010 is at offset 10. A deletion after each
// listing's first page moves it back into that page; an upload that sorts
// first, between the listings, puts it back where it was. (onList runs as a
// page request arrives.)
function shiftingBucket() {
  const bucket: Bucket = new Map();
  for (let n = 0; n <= 20; n += 1) bucket.set(`m${String(n).padStart(3, "0")}.png`, image(n));
  const onList = (call: number) => {
    if (call === 1) bucket.delete("m000.png");
    if (call === 3) bucket.set("a000.png", image(100));
    if (call === 4) bucket.delete("m001.png");
  };
  return { bucket, onList };
}

describe("the media backup", () => {
  it("copies every object once, with a manifest that matches, while uploads shift the listing", async () => {
    const bucket: Bucket = new Map();
    for (let n = 0; n < 25; n += 1) bucket.set(`lesson-images/media_${String(n).padStart(3, "0")}.png`, image(n));
    bucket.set("top.webp", image(99));
    const url = await serve(bucket, {
      // An upload whose name sorts first lands between the pages of the first listing.
      onList: (call) => { if (call === 2) bucket.set("lesson-images/media_000a.png", image(100)); },
    });
    const result = await backup(url, 10);
    expect(result.code).toBe(0);
    const manifest = JSON.parse(await readFile(join(result.out, "manifest.json"), "utf8")) as { objects: { path: string; size: number; sha256: string }[] };
    const paths = manifest.objects.map((object) => object.path);
    expect(new Set(paths).size).toBe(paths.length);
    expect(paths).toEqual([...bucket.keys()].sort((a, b) => a.localeCompare(b)));
    for (const object of manifest.objects) {
      const body = await readFile(join(result.out, "objects", object.path));
      expect(createHash("sha256").update(body).digest("hex")).toBe(object.sha256);
      expect(body.length).toBe(object.size);
    }
    expect(JSON.parse(result.stdout)).toMatchObject({ status: "ok", objects: 27, vanished: 0 });
    expect((await readdir(join(result.out, "objects", "lesson-images"))).length).toBe(26);
  }, 60_000);

  it("skips an object deleted after it was listed", async () => {
    const bucket: Bucket = new Map([["a.png", image(1)], ["b.png", image(2)]]);
    const url = await serve(bucket, { status: (path) => (path === "b.png" ? 404 : null) });
    const result = await backup(url);
    expect(result.code).toBe(0);
    expect(JSON.parse(result.stdout)).toMatchObject({ status: "ok", objects: 1, vanished: 1 });
  }, 60_000);

  it("fetches directly an object the dump names that both listings missed", async () => {
    const unchecked = shiftingBucket();
    const missed = await backup(await serve(unchecked.bucket, { onList: unchecked.onList }), 10);
    expect(missed.code).toBe(0);
    expect(unchecked.bucket.has("m010.png")).toBe(true);
    expect(await manifestPaths(missed.out)).not.toContain("m010.png");
    await new Promise<void>((done) => server!.close(() => done()));

    const checked = shiftingBucket();
    const result = await backup(await serve(checked.bucket, { onList: checked.onList }), 10, [
      { path: "m010.png", size: image(10).length },
      { path: "m005.png", size: null },
    ]);
    expect(result.code).toBe(0);
    const paths = await manifestPaths(result.out);
    expect(paths).toEqual([...checked.bucket.keys()].sort((a, b) => a.localeCompare(b)));
    expect(await readFile(join(result.out, "objects", "m010.png"))).toEqual(image(10));
    expect(JSON.parse(result.stdout)).toMatchObject({ status: "ok", objects: 20, vanished: 2, referenced: 2, fetchedDirectly: 1 });
  }, 60_000);

  it("fails when an object the dump names is gone, listed or not, naming none", async () => {
    const bucket: Bucket = new Map([["a.png", image(1)], [`lesson-images/${SECRET}.png`, image(2)]]);
    const url = await serve(bucket, { status: (path) => (path.includes(SECRET) ? 404 : null) });
    const result = await backup(url, 1000, [
      { path: "a.png", size: image(1).length },
      { path: `lesson-images/${SECRET}.png`, size: null },
      { path: `lesson-images/${SECRET}-unlisted.png`, size: 4 },
    ]);
    expect(result.code).toBe(1);
    expect(JSON.parse(result.stderr.trim())).toEqual({ status: "failed", reason: "referenced_missing", missing: 2, referenced: 3 });
    expect(result.stderr + result.stdout).not.toContain(SECRET);
    await expect(readFile(join(result.out, "manifest.json"))).rejects.toThrow();
  }, 60_000);

  it("refuses an object of another size than its row records, listed or fetched directly", async () => {
    const bucket: Bucket = new Map([["a.png", image(1)], [`lesson-images/${SECRET}.png`, image(2)]]);
    for (const unlisted of [new Set<string>(), new Set([`lesson-images/${SECRET}.png`])]) {
      const result = await backup(await serve(bucket, { unlisted }), 1000, [
        { path: "a.png", size: image(1).length },
        { path: `lesson-images/${SECRET}.png`, size: image(2).length + 100 },
      ]);
      expect(result.code).toBe(1);
      expect(JSON.parse(result.stderr.trim())).toMatchObject({ status: "failed", reason: "download_failed", attempts: 1, error: "SizeMismatch" });
      expect(result.stderr + result.stdout).not.toContain(SECRET);
      await new Promise<void>((done) => server!.close(() => done()));
      server = null;
    }
  }, 60_000);

  it("holds an object several rows point to at the size they record, and refuses two sizes", async () => {
    const url = await serve(new Map([["a.png", image(1)]]));
    const size = image(1).length;
    for (const [rows, outcome] of [
      [[size, size], "ok"],
      [[size + 100, null], "SizeMismatch"],
      [[null, size + 100], "SizeMismatch"],
      [[null, size], "ok"],
      [[size, size + 1], "referenced_size_conflict"],
    ] as const) {
      const result = await backup(url, 1000, rows.map((rowSize) => ({ path: "a.png", size: rowSize })));
      if (outcome === "ok") {
        expect(result.code, result.stderr).toBe(0);
        expect(JSON.parse(result.stdout)).toMatchObject({ status: "ok", objects: 1, referenced: 1 });
      } else {
        expect(result.code).toBe(1);
        expect(JSON.parse(result.stderr.trim())).toMatchObject(outcome === "SizeMismatch"
          ? { reason: "download_failed", error: "SizeMismatch" }
          : { reason: "referenced_size_conflict" });
      }
    }
  }, 60_000);

  it("fails when every listed object answers 404", async () => {
    const bucket: Bucket = new Map(Array.from({ length: 5 }, (_, n) => [`m${n}.png`, image(n)] as const));
    const result = await backup(await serve(bucket, { status: () => 404 }));
    expect(result.code).toBe(1);
    expect(JSON.parse(result.stderr.trim())).toEqual({ status: "failed", reason: "downloads_unavailable", listed: 5 });
  }, 60_000);

  it("refuses a list of referenced objects it cannot read", async () => {
    const url = await serve(new Map([["a.png", image(1)]]));
    for (const referenced of [`${SECRET} not json`, JSON.stringify({ path: "a.png" }), JSON.stringify([{ path: "a.png", size: "4" }]), JSON.stringify([{ size: 4 }])]) {
      const result = await backup(url, 1000, referenced);
      expect(result.code).toBe(1);
      expect(JSON.parse(result.stderr.trim())).toEqual({ status: "failed", reason: "referenced_unreadable" });
      expect(result.stderr).not.toContain(SECRET);
    }
  }, 60_000);

  it("names no object and repeats no response when it fails", async () => {
    const bucket: Bucket = new Map([[`lesson-images/${SECRET}.png`, image(1)]]);
    const refused = await backup(await serve(bucket, { status: () => 403 }));
    expect(refused.code).toBe(1);
    expect(JSON.parse(refused.stderr.trim())).toEqual({ status: "failed", reason: "download_failed", object: 0, attempts: 1, httpStatus: 403 });
    expect(refused.stderr + refused.stdout).not.toContain(SECRET);
    await new Promise<void>((done) => server!.close(() => done()));

    const garbled = await backup(await serve(bucket, { listBody: () => `${SECRET} not json` }));
    expect(garbled.code).toBe(1);
    expect(JSON.parse(garbled.stderr.trim())).toMatchObject({ status: "failed", reason: "list_unreadable" });
    expect(garbled.stderr + garbled.stdout).not.toContain(SECRET);
  }, 60_000);

  it("is checked by the workflow against the restored dump's media rows", async () => {
    const workflow = await readFile(join(repo, ".github/workflows/backup.yml"), "utf8");
    const restore = workflow.indexOf("- name: Restore the dump");
    const copy = workflow.indexOf("- name: Copy the media bucket");
    const encrypt = workflow.indexOf("- name: Encrypt");
    expect(restore).toBeGreaterThan(0);
    expect(copy).toBeGreaterThan(restore);
    expect(workflow.slice(restore, copy)).toContain("PRIMORIA_RESTORE_MEDIA_PATHS: ${{ runner.temp }}/media-referenced.json");
    expect(workflow.slice(copy, encrypt)).toContain("PRIMORIA_MEDIA_REFERENCED: ${{ runner.temp }}/media-referenced.json");
  });

  it("runs the workflow's steps with pipefail", async () => {
    const workflow = await readFile(resolve(__dirname, "../../../.github/workflows/backup.yml"), "utf8");
    expect(workflow).toMatch(/^defaults:\n {2}run:\n {4}shell: bash$/m);
  });
});
