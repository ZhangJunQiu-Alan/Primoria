#!/usr/bin/env node
// Copies every object of the media bucket (Supabase Storage) into
// <out-dir>/objects, with <out-dir>/manifest.json listing sizes and SHA-256
// sums: the database dump holds the media rows, the bucket the bytes they
// point to.
//
//   SUPABASE_URL=… SUPABASE_SECRET_KEY=… node scripts/backup-media.mjs <out-dir>
//
// PRIMORIA_MEDIA_BUCKET names another bucket (default lesson-media).
// Its output reaches a public workflow log: a failure names its kind, HTTP
// status and attempt count, never an object name or a response.
import { createHash } from "node:crypto";
import { mkdir, writeFile } from "node:fs/promises";
import { dirname, join, resolve, sep } from "node:path";

const PAGE = Number(process.env.PRIMORIA_MEDIA_LIST_PAGE) || 1000;

class BackupError extends Error {
  constructor(reason, detail = {}) {
    super(reason);
    this.reason = reason;
    this.detail = detail;
  }
}

function fail(error) {
  const report = error instanceof BackupError
    ? { status: "failed", reason: error.reason, ...error.detail }
    : { status: "failed", reason: "unexpected", error: error?.name ?? "Error", ...(typeof error?.code === "string" ? { code: error.code } : {}) };
  console.error(JSON.stringify(report));
  process.exit(1);
}
process.on("unhandledRejection", fail);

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

class Refused extends Error {
  constructor(status) {
    super(`HTTP ${status}`);
    this.status = status;
    // A refusal is not retried; a server error or a dropped connection is.
    this.permanent = status < 500 && status !== 429;
  }
}

async function request(path, init) {
  const res = await fetch(path, { ...init, headers: { ...headers, ...init?.headers }, signal: AbortSignal.timeout(60_000) });
  if (!res.ok) throw new Refused(res.status);
  return res;
}

async function withRetry(reason, detail, run) {
  for (let attempt = 1; ; attempt += 1) {
    try {
      return await run();
    } catch (error) {
      if (error instanceof BackupError) throw error;
      if (attempt >= 4 || error?.permanent) {
        throw new BackupError(reason, { ...detail, attempts: attempt, ...(error instanceof Refused ? { httpStatus: error.status } : { error: error?.name ?? "Error" }) });
      }
      await new Promise((done) => setTimeout(done, 500 * 2 ** attempt));
    }
  }
}

// The list API returns one folder level at a time (a folder has no id), in
// pages by offset: an upload or a deletion meanwhile shifts later pages.
async function list(prefix, found) {
  for (let offset = 0; ; offset += PAGE) {
    const page = await withRetry("list_failed", { page: offset / PAGE }, async () => {
      const res = await request(`${url}/storage/v1/object/list/${encodeURIComponent(bucket)}`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ prefix, limit: PAGE, offset, sortBy: { column: "name", order: "asc" } }),
      });
      const text = await res.text();
      try {
        return JSON.parse(text);
      } catch {
        throw new BackupError("list_unreadable", { page: offset / PAGE });
      }
    });
    if (!Array.isArray(page)) throw new BackupError("list_unreadable", { page: offset / PAGE });
    for (const entry of page) {
      if (typeof entry?.name !== "string" || !entry.name) throw new BackupError("list_unreadable", { page: offset / PAGE });
      const path = prefix ? `${prefix}/${entry.name}` : entry.name;
      if (entry.id === null) await list(path, found);
      else found.set(path, typeof entry.metadata?.size === "number" ? entry.metadata.size : null);
    }
    if (page.length < PAGE) return found;
  }
}

const objectsDir = join(out, "objects");
const manifest = [];
let bytes = 0;
let vanished = 0;
let next = 0;
let objects = [];
async function worker() {
  while (next < objects.length) {
    const index = next++;
    const object = objects[index];
    const target = resolve(objectsDir, object.path);
    if (!target.startsWith(objectsDir + sep)) throw new BackupError("unsafe_object_path", { object: index });
    const body = await withRetry("download_failed", { object: index }, async () => {
      let res;
      try {
        res = await request(objectUrl(object.path));
      } catch (error) {
        // Deleted since it was listed: not part of the bucket any more.
        if (error instanceof Refused && error.status === 404) return null;
        throw error;
      }
      const data = Buffer.from(await res.arrayBuffer());
      if (object.size !== null && data.length !== object.size) throw Object.assign(new Error("size mismatch"), { name: "SizeMismatch" });
      return data;
    });
    if (!body) {
      vanished += 1;
      continue;
    }
    await mkdir(dirname(target), { recursive: true });
    await writeFile(target, body);
    bytes += body.length;
    manifest.push({ path: object.path, size: body.length, sha256: createHash("sha256").update(body).digest("hex") });
  }
}

try {
  // Two full listings, merged: an object present throughout is in at least
  // one of them whatever shifted, and each path is copied once.
  const listed = await list("", await list("", new Map()));
  objects = [...listed.entries()].map(([path, size]) => ({ path, size })).sort((a, b) => a.path.localeCompare(b.path));
  await mkdir(objectsDir, { recursive: true });
  await Promise.all(Array.from({ length: 8 }, worker));
  manifest.sort((a, b) => a.path.localeCompare(b.path));
  await writeFile(join(out, "manifest.json"), JSON.stringify({ bucket, objects: manifest }, null, 2));
} catch (error) {
  fail(error);
}
console.log(JSON.stringify({ status: "ok", bucket, objects: manifest.length, bytes, vanished }));
