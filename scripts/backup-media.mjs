#!/usr/bin/env node
// Copies every object of the media bucket (Supabase Storage) into
// <out-dir>/objects, with <out-dir>/manifest.json listing sizes and SHA-256
// sums: the database dump holds the media rows, the bucket the bytes they
// point to.
//
//   SUPABASE_URL=… SUPABASE_SECRET_KEY=… node scripts/backup-media.mjs <out-dir>
//
// PRIMORIA_MEDIA_BUCKET names another bucket (default lesson-media).
// PRIMORIA_MEDIA_REFERENCED=<file> holds the objects the database dump points
// to (a JSON array of {path, size}, from pg-restore-drill.sh): each must end up
// in the manifest, fetched directly when the listing missed it, at the size its
// row records, or the backup fails. The app never deletes an object, so one
// the dump names is there.
// Its output reaches a public workflow log: a failure names its kind, HTTP
// status and attempt count, never an object name or a response.
import { createHash } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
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

async function readReferenced(file) {
  let parsed;
  try {
    parsed = JSON.parse(await readFile(file, "utf8"));
  } catch {
    throw new BackupError("referenced_unreadable");
  }
  if (!Array.isArray(parsed)) throw new BackupError("referenced_unreadable");
  const referenced = new Map();
  for (const entry of parsed) {
    const size = entry?.size ?? null;
    if (typeof entry?.path !== "string" || !entry.path || (size !== null && !Number.isInteger(size))) throw new BackupError("referenced_unreadable");
    // Rows sharing an object: a size one of them records holds, and two
    // sizes for one object cannot both be met.
    const previous = referenced.get(entry.path) ?? null;
    if (previous !== null && size !== null && previous !== size) throw new BackupError("referenced_size_conflict");
    referenced.set(entry.path, previous ?? size);
  }
  return referenced;
}

const objectsDir = join(out, "objects");
const manifest = [];
let bytes = 0;
let vanished = 0;
let missing = 0;
let next = 0;
let objects = [];
let referenced = new Map();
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
      // Not a transfer fault (a cut-short body fails the read): not retried.
      if (object.size !== null && data.length !== object.size) throw Object.assign(new Error("size mismatch"), { name: "SizeMismatch", permanent: true });
      return data;
    });
    if (!body) {
      // An object the dump names is never let go as deleted.
      if (object.direct) missing += 1;
      else if (!referenced.has(object.path)) vanished += 1;
      continue;
    }
    await mkdir(dirname(target), { recursive: true });
    await writeFile(target, body);
    bytes += body.length;
    manifest.push({ path: object.path, size: body.length, sha256: createHash("sha256").update(body).digest("hex") });
  }
}

async function copy(list) {
  objects = list;
  next = 0;
  await Promise.all(Array.from({ length: 8 }, worker));
}

let direct = [];
try {
  const referencedFile = process.env.PRIMORIA_MEDIA_REFERENCED?.trim();
  if (referencedFile) referenced = await readReferenced(referencedFile);
  // Offset pages shift while objects come and go, so a listing can miss one
  // even twice: two full listings, merged, each path copied once, and the
  // objects the dump names checked against what was copied.
  const listed = await list("", await list("", new Map()));
  await mkdir(objectsDir, { recursive: true });
  // The size a referenced object's row records, else the listing's.
  await copy([...listed.entries()].map(([path, size]) => ({ path, size: referenced.get(path) ?? size })).sort((a, b) => a.path.localeCompare(b.path)));
  // Every listed object answered 404: the downloads are broken, not the bucket emptied.
  if (listed.size > 0 && manifest.length === 0) throw new BackupError("downloads_unavailable", { listed: listed.size });
  const copied = new Set(manifest.map((object) => object.path));
  direct = [...referenced].filter(([path]) => !copied.has(path)).map(([path, size]) => ({ path, size, direct: true }));
  await copy(direct);
  if (missing) throw new BackupError("referenced_missing", { missing, referenced: referenced.size });
  manifest.sort((a, b) => a.path.localeCompare(b.path));
  await writeFile(join(out, "manifest.json"), JSON.stringify({ bucket, objects: manifest }, null, 2));
} catch (error) {
  fail(error);
}
console.log(JSON.stringify({ status: "ok", bucket, objects: manifest.length, bytes, vanished, referenced: referenced.size, fetchedDirectly: direct.length }));
