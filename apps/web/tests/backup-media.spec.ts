import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtemp, readFile, readdir, rm } from "node:fs/promises";
import { createServer, type Server } from "node:http";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, describe, expect, it } from "vitest";

// scripts/backup-media.mjs against a stand-in for the Storage API. Its output
// reaches a public workflow log.

const script = resolve(__dirname, "../../../scripts/backup-media.mjs");
const SECRET = "PRIVATEMARKER";

type Bucket = Map<string, Buffer>;
type Hooks = { onList?: (call: number) => void; status?: (path: string) => number | null; listBody?: () => string };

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

async function backup(url: string, page = 1000) {
  dir = await mkdtemp(join(tmpdir(), "backup-media-"));
  const out = join(dir, "media");
  return await new Promise<{ code: number; stdout: string; stderr: string; out: string }>((done) => {
    execFile(process.execPath, [script, out], {
      env: { ...process.env, SUPABASE_URL: url, SUPABASE_SECRET_KEY: "sb_secret_test", PRIMORIA_MEDIA_LIST_PAGE: String(page) },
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

  it("runs the workflow's steps with pipefail", async () => {
    const workflow = await readFile(resolve(__dirname, "../../../.github/workflows/backup.yml"), "utf8");
    expect(workflow).toMatch(/^defaults:\n {2}run:\n {4}shell: bash$/m);
  });
});
