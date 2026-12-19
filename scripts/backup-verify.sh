#!/usr/bin/env bash
# Proves a weekly GitHub backup restores: downloads the run's artifact,
# decrypts it outside the checkout (a private temporary directory, removed on
# exit), checks the dump against its checksum and every media object against
# the manifest, then restores the dump with pg-restore-drill.sh.
#
#   scripts/backup-verify.sh <run-id> <age-identity-file>
#
# PRIMORIA_BACKUP_KEEP_DIR=<dir outside the repository> keeps the decrypted
# backup there (to put media back into the bucket, say).
set -euo pipefail
umask 077

REPO_DIR="$(cd "$(dirname "$0")/.." && pwd)"
USAGE="usage: scripts/backup-verify.sh <run-id> <age-identity-file>"
RUN_ID="${1:?$USAGE}"
IDENTITY="${2:?$USAGE}"
failed() {
  printf '{"status":"failed","reason":"%s"}\n' "$1" >&2
  exit 1
}
[[ "$RUN_ID" =~ ^[0-9]+$ ]] || failed run_id_not_numeric
[[ -r "$IDENTITY" ]] || failed identity_unreadable

KEEP="${PRIMORIA_BACKUP_KEEP_DIR:-}"
if [[ -n "$KEEP" ]]; then
  mkdir -p "$KEEP"
  WORK="$(cd "$KEEP" && pwd -P)"
  case "$WORK/" in "$(cd "$REPO_DIR" && pwd -P)"/*) failed keep_dir_inside_repository ;; esac
else
  WORK="$(mktemp -d)"
  trap 'rm -rf "$WORK"' EXIT
fi

(cd "$REPO_DIR" && gh run download "$RUN_ID" -n "primoria-backup-$RUN_ID" -D "$WORK/artifact")
shopt -s nullglob
archives=("$WORK"/artifact/primoria-backup-*.tar.age)
[[ ${#archives[@]} -eq 1 ]] || failed archive_not_found
age -d -i "$IDENTITY" "${archives[0]}" | tar -x -C "$WORK"
dumps=("$WORK"/db/primoria-*.dump)
[[ ${#dumps[@]} -eq 1 ]] || failed dump_not_found

# The dump's checksum and the media manifest, checked byte for byte.
node - "${dumps[0]}" "$WORK/media" <<'NODE'
const { createHash } = require("node:crypto");
const { readFileSync } = require("node:fs");
const { join } = require("node:path");
const [dump, media] = process.argv.slice(2);
const sha = (file) => createHash("sha256").update(readFileSync(file)).digest("hex");
const expected = readFileSync(`${dump}.sha256`, "utf8").trim().split(/\s+/)[0];
if (sha(dump) !== expected) throw new Error("dump checksum mismatch");
const { objects } = JSON.parse(readFileSync(join(media, "manifest.json"), "utf8"));
let bad = 0;
for (const object of objects) {
  try {
    const body = readFileSync(join(media, "objects", object.path));
    if (body.length !== object.size || createHash("sha256").update(body).digest("hex") !== object.sha256) bad += 1;
  } catch {
    bad += 1;
  }
}
if (bad) throw new Error(`${bad} media objects do not match the manifest`);
console.log(JSON.stringify({ dump: "checksum ok", media: objects.length }));
NODE

PRIMORIA_RESTORE_DUMP="${dumps[0]}" "$REPO_DIR/scripts/pg-restore-drill.sh"
