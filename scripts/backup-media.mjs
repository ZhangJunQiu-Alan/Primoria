#!/usr/bin/env node
// Copies every object of the media bucket (Supabase Storage) into
// <out-dir>/objects, with <out-dir>/manifest.json listing sizes and SHA-256
// sums: the database dump holds the media rows, the bucket the bytes they
// point to.
//
//   SUPABASE_URL=… SUPABASE_SECRET_KEY=… node scripts/backup-media.mjs <out-dir>
//
// PRIMORIA_MEDIA_BUCKET names another bucket (default lesson-media).
import { createHash } from "node:crypto";
import { mkdir, writeFile } from "node:fs/promises";
import { dirname, join, resolve, sep } from "node:path";

const url = process.env.SUPABASE_URL?.trim().replace(/\/+$/, "");
const key = process.env.SUPABASE_SECRET_KEY?.trim();
const bucket = process.env.PRIMORIA_MEDIA_BUCKET?.trim() || "lesson-media";
const out = process.argv[2] ? resolve(process.argv[2]) : null;
if (!url || !key || !out) {
  console.error("usage: SUPABASE_URL=… SUPABASE_SECRET_KEY=… node scripts/backup-media.mjs <out-dir>");
  process.exit(2);
}

// New sb_secret_ keys go only on apikey; a legacy service_role JWT is also the bearer.
const headers = key.startsWith("eyJ") ? { apikey: key, Authorization: `Bearer ${key}` } : { apikey: key };
const objectUrl = (path) => `${url}/storage/v1/object/${encodeURIComponent(bucket)}/${path.split("/").map(encodeURIComponent).join("/")}`;

async function withRetry(what, run) {
  for (let attempt = 1; ; attempt += 1) {
    try {
      return await run();
    } catch (error) {
      if (attempt >= 4 || error?.permanent) throw new Error(`${what}: ${error?.message ?? error}`);
      await new Promise((done) => setTimeout(done, 500 * 2 ** attempt));
    }
  }
}

async function request(path, init) {
  const res = await fetch(path, { ...init, headers: { ...headers, ...init?.headers }, signal: AbortSignal.timeout(60_000) });
  if (!res.ok) {
    const error = new Error(`HTTP ${res.status}`);
    // A refusal is not retried; a server error or a dropped connection is.
    error.permanent = res.status < 500 && res.status !== 429;
    throw error;
  }
  return res;
}

// The list API returns one folder level at a time; a folder has no id.
async function list(prefix) {
  const found = [];
  for (let offset = 0; ; offset += 1000) {
    const page = await withRetry(`list ${prefix || "/"}`, async () => {
      const res = await request(`${url}/storage/v1/object/list/${encodeURIComponent(bucket)}`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ prefix, limit: 1000, offset, sortBy: { column: "name", order: "asc" } }),
      });
      return res.json();
    });
    if (!Array.isArray(page)) throw new Error(`list ${prefix || "/"}: not a list`);
    for (const entry of page) {
      const path = prefix ? `${prefix}/${entry.name}` : entry.name;
      if (entry.id === null) found.push(...(await list(path)));
      else found.push({ path, size: typeof entry.metadata?.size === "number" ? entry.metadata.size : null });
    }
    if (page.length < 1000) return found;
  }
}

const objectsDir = join(out, "objects");
const objects = await list("");
const manifest = [];
let bytes = 0;
let next = 0;
async function worker() {
  while (next < objects.length) {
    const object = objects[next++];
    const target = resolve(objectsDir, object.path);
    if (!target.startsWith(objectsDir + sep)) throw new Error(`unsafe object path: ${object.path}`);
    const body = await withRetry(`get ${object.path}`, async () => {
      const data = Buffer.from(await (await request(objectUrl(object.path))).arrayBuffer());
      if (object.size !== null && data.length !== object.size) throw new Error(`size ${data.length}, listed ${object.size}`);
      return data;
    });
    await mkdir(dirname(target), { recursive: true });
    await writeFile(target, body);
    bytes += body.length;
    manifest.push({ path: object.path, size: body.length, sha256: createHash("sha256").update(body).digest("hex") });
  }
}
await mkdir(objectsDir, { recursive: true });
await Promise.all(Array.from({ length: 8 }, worker));
manifest.sort((a, b) => a.path.localeCompare(b.path));
await writeFile(join(out, "manifest.json"), JSON.stringify({ bucket, objects: manifest }, null, 2));
console.log(JSON.stringify({ status: "ok", bucket, objects: manifest.length, bytes }));
