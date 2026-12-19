#!/usr/bin/env bash
# Proves a weekly GitHub backup restores: downloads the run's artifact,
# decrypts it outside the checkout (a private temporary directory, removed on
# exit), checks the dump against its checksum and every media object against
# the manifest, then restores the dump with pg-restore-drill.sh.
#
#   scripts/backup-verify.sh <run-id> <age-identity-file>
#
# PRIMORIA_BACKUP_KEEP_DIR=<dir outside the repository> keeps the decrypted
# backup there (to put media back into the bucket, say). Either way the
# directory is refused inside the checkout before anything is downloaded.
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

# Inside a checkout: the directory is this checkout or below it, or below any
# Git working tree (another worktree of this public repository, say). -ef
# compares the directories themselves, so neither a symlink nor another
# capitalization of the path (a case-insensitive macOS volume) gets past it.
inside_repository() {
  local dir="$1"
  while :; do
    if [[ "$dir" -ef "$REPO_DIR" || -e "$dir/.git" ]]; then return 0; fi
    if [[ "$dir" == / || "$dir" == . ]]; then return 1; fi
    dir="$(dirname "$dir")"
  done
}
# The restore drill copies the dump under TMPDIR, kept directory or not: it is
# refused here, before anything is downloaded. Directories are taken as the
# filesystem has them (cd -P), so a symlink followed by ".." cannot point a
# check at another directory (the drill resolves TMPDIR the same way).
TMP_PARENT="$(cd -P -- "${TMPDIR:-/tmp}" 2>/dev/null && pwd -P)" || failed temp_dir_unusable
if inside_repository "$TMP_PARENT"; then failed temp_dir_inside_repository; fi
KEEP="${PRIMORIA_BACKUP_KEEP_DIR:-}"
if [[ -n "$KEEP" ]]; then
  mkdir -p "$KEEP"
  WORK="$(cd -P -- "$KEEP" && pwd -P)"
  if inside_repository "$WORK"; then failed keep_dir_inside_repository; fi
else
  WORK="$(mktemp -d "$TMP_PARENT/primoria-verify.XXXXXX")"
  trap 'rm -rf "$WORK"' EXIT
  WORK="$(cd -P -- "$WORK" && pwd -P)"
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

PRIMORIA_RESTORE_DUMP="${dumps[0]}" PRIMORIA_RESTORE_MEDIA_PATHS="$WORK/media-referenced.json" \
  "$REPO_DIR/scripts/pg-restore-drill.sh"

# Every object the restored media rows point to is in the copied bucket, at
# the size its row records (the manifest's sizes were checked above).
node - "$WORK/media" "$WORK/media-referenced.json" <<'NODE'
const { readFileSync } = require("node:fs");
const { join } = require("node:path");
const [media, file] = process.argv.slice(2);
const copied = new Map(JSON.parse(readFileSync(join(media, "manifest.json"), "utf8")).objects.map((object) => [object.path, object.size]));
const referenced = JSON.parse(readFileSync(file, "utf8"));
const missing = referenced.filter((object) => !copied.has(object.path)).length;
if (missing) throw new Error(`${missing} of ${referenced.length} media objects the dump points to are not in the backup`);
const resized = referenced.filter((object) => object.size !== null && copied.get(object.path) !== object.size).length;
if (resized) throw new Error(`${resized} of ${referenced.length} media objects differ in size from the rows that point to them`);
console.log(JSON.stringify({ media: "covers the dump", referenced: referenced.length }));
NODE
