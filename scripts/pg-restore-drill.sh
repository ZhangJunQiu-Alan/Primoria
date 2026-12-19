#!/usr/bin/env bash
# Restore proof for the latest off-site backup, in an isolated, disposable
# PostgreSQL container (never against the live database).
set -euo pipefail
umask 077

REPO_DIR="$(cd "$(dirname "$0")/.." && pwd)"
ENV_FILE="${PRIMORIA_BACKUP_ENV_FILE:-$REPO_DIR/.env.supabase}"
if [[ -f "$ENV_FILE" ]]; then
  set -a
  # shellcheck disable=SC1090
  source "$ENV_FILE"
  set +a
fi

# PRIMORIA_RESTORE_DUMP=<file> restores a local dump instead of the latest
# remote one. PRIMORIA_RESTORE_MEDIA_PATHS=<file> receives the Storage objects
# the restored media rows point to, as a JSON array of {path, size}.
LOCAL_DUMP="${PRIMORIA_RESTORE_DUMP:-}"
if [[ -z "$LOCAL_DUMP" ]]; then
  : "${COS_ENDPOINT_URL:?COS_ENDPOINT_URL is required}"
  : "${COS_REGION:?COS_REGION is required}"
  : "${COS_BUCKET:?COS_BUCKET is required}"
  : "${COS_ACCESS_KEY_ID:?COS_ACCESS_KEY_ID is required}"
  : "${COS_SECRET_ACCESS_KEY:?COS_SECRET_ACCESS_KEY is required}"
fi

COS_PREFIX="${COS_PREFIX:-primoria/postgres}"
AWS_CLI_IMAGE="${PRIMORIA_AWS_CLI_IMAGE:-amazon/aws-cli:2.27.49}"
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
# The dump is copied under TMPDIR: never inside a checkout. It is taken as
# the filesystem has it (cd -P), as mktemp will, so a symlink followed by ".."
# cannot point the check at another directory.
if ! TMP_PARENT="$(cd -P -- "${TMPDIR:-/tmp}" 2>/dev/null && pwd -P)"; then
  echo '{"status":"failed","reason":"temp_dir_unusable"}' >&2
  exit 1
fi
if inside_repository "$TMP_PARENT"; then
  echo '{"status":"failed","reason":"temp_dir_inside_repository"}' >&2
  exit 1
fi
WORK_DIR="$(mktemp -d "$TMP_PARENT/primoria-restore.XXXXXX")"
if inside_repository "$(cd -P -- "$WORK_DIR" && pwd -P)"; then
  rm -rf "$WORK_DIR"
  echo '{"status":"failed","reason":"temp_dir_inside_repository"}' >&2
  exit 1
fi
CONTAINER="primoria-restore-drill-$$"
VOLUME="$CONTAINER-data"
PASSWORD="restore-drill-$RANDOM-$RANDOM"
STARTED_AT="$(date +%s)"

cleanup() {
  docker rm -f "$CONTAINER" >/dev/null 2>&1 || true
  docker volume rm "$VOLUME" >/dev/null 2>&1 || true
  rm -rf "$WORK_DIR"
}
trap cleanup EXIT

aws_cli() {
  docker run --rm \
    -e AWS_ACCESS_KEY_ID="$COS_ACCESS_KEY_ID" \
    -e AWS_SECRET_ACCESS_KEY="$COS_SECRET_ACCESS_KEY" \
    -e AWS_DEFAULT_REGION="$COS_REGION" \
    -v "$WORK_DIR:/restore" \
    "$AWS_CLI_IMAGE" --endpoint-url "$COS_ENDPOINT_URL" "$@"
}

if [[ -n "$LOCAL_DUMP" ]]; then
  FILE="$(basename "$LOCAL_DUMP")"
  KEY="$LOCAL_DUMP"
  cp "$LOCAL_DUMP" "$WORK_DIR/$FILE"
else
  KEY="$(aws_cli s3api list-objects-v2 --bucket "$COS_BUCKET" --prefix "$COS_PREFIX/" \
    --query "reverse(sort_by(Contents[?ends_with(Key, '.dump')], &LastModified))[0].Key" --output text)"
  [[ -n "$KEY" && "$KEY" != "None" ]] || { echo '{"status":"failed","reason":"no_remote_backup"}'; exit 1; }

  FILE="$(basename "$KEY")"
  aws_cli s3 cp "s3://$COS_BUCKET/$KEY" "/restore/$FILE" --only-show-errors
  aws_cli s3 cp "s3://$COS_BUCKET/$KEY.sha256" "/restore/$FILE.sha256" --only-show-errors
  (cd "$WORK_DIR" && sha256sum -c "$FILE.sha256")
fi

docker volume create "$VOLUME" >/dev/null
# Reachable from this machine only, for the forward-migration check below.
docker run -d --name "$CONTAINER" -p 127.0.0.1::5432 -e POSTGRES_PASSWORD="$PASSWORD" \
  -e POSTGRES_DB=primoria_restore -v "$VOLUME:/var/lib/postgresql/data" "${PRIMORIA_RESTORE_IMAGE:-pgvector/pgvector:pg17}" >/dev/null
for _ in $(seq 1 60); do
  docker exec -e PGPASSWORD="$PASSWORD" "$CONTAINER" pg_isready -U postgres -d primoria_restore >/dev/null 2>&1 && break
  sleep 1
done
docker exec -e PGPASSWORD="$PASSWORD" "$CONTAINER" pg_isready -U postgres -d primoria_restore >/dev/null
docker cp "$WORK_DIR/$FILE" "$CONTAINER:/tmp/restore.dump"
# The dump holds public, agent_runtime and drizzle; vector lives in public there.
docker exec -e PGPASSWORD="$PASSWORD" "$CONTAINER" psql -U postgres -d primoria_restore \
  -v ON_ERROR_STOP=1 -qc "drop schema public cascade"
docker exec -e PGPASSWORD="$PASSWORD" "$CONTAINER" pg_restore -U postgres -d primoria_restore \
  --no-owner --no-privileges --exit-on-error /tmp/restore.dump

# The migration ledgers came with the data: without them the next bootstrap
# would replay every migration against existing tables.
for ledger in drizzle.__drizzle_migrations agent_runtime.schema_migrations; do
  count="$(docker exec -e PGPASSWORD="$PASSWORD" "$CONTAINER" psql -U postgres -d primoria_restore \
    -v ON_ERROR_STOP=1 -Atc "select count(*) from $ledger")"
  [[ "$count" -gt 0 ]] || { echo "restored database has no rows in $ledger" >&2; exit 1; }
done

# A recovery deploys the current code: bring the restored schema forward the
# way a release does (an older backup gains the newer tables here), twice, to
# prove the ledger keeps bootstrap idempotent.
PORT="$(docker port "$CONTAINER" 5432/tcp | head -1 | sed 's/.*://')"
RESTORED_URL="postgresql://postgres:$PASSWORD@127.0.0.1:$PORT/primoria_restore"
for _ in 1 2; do
  (cd "$REPO_DIR" && env DATABASE_URL="$RESTORED_URL" DATABASE_MIGRATION_URL= DATABASE_SSL=false PRIMORIA_DISABLE_LOCAL_ENV=1 \
    pnpm --silent db:bootstrap:schemas >/dev/null)
done

PUBLIC_TABLES=(users courses lessons learning_events lesson_generation_jobs learning_progress_jobs extractor_jobs chat_attachments)
AGENT_TABLES=(runs events thread_stops checkpoints checkpoint_blobs checkpoint_writes checkpoint_migrations)
for table in "${PUBLIC_TABLES[@]}"; do
  docker exec -e PGPASSWORD="$PASSWORD" "$CONTAINER" psql -U postgres -d primoria_restore \
    -v ON_ERROR_STOP=1 -Atc "select count(*) from public.$table" >/dev/null
done
for table in "${AGENT_TABLES[@]}"; do
  docker exec -e PGPASSWORD="$PASSWORD" "$CONTAINER" psql -U postgres -d primoria_restore \
    -v ON_ERROR_STOP=1 -Atc "select count(*) from agent_runtime.$table" >/dev/null
done

docker exec -e PGPASSWORD="$PASSWORD" "$CONTAINER" psql -U postgres -d primoria_restore \
  -v ON_ERROR_STOP=1 -Atc "
    do \$\$ begin
      if exists (
        select 1 from agent_runtime.events event
        left join agent_runtime.runs run on run.id = event.run_id
        where run.id is null
      ) then raise exception 'orphaned agent event'; end if;
      if exists (
        select 1 from agent_runtime.runs
        where status not in ('queued', 'running', 'completed', 'failed', 'cancelled')
           or attempts < 0 or max_attempts <= 0
      ) then raise exception 'invalid agent run state'; end if;
    end \$\$;
    select id, owner_id, status from agent_runtime.runs order by created_at desc limit 1;
  " >/dev/null

MEDIA_REFERENCED="$(docker exec -e PGPASSWORD="$PASSWORD" "$CONTAINER" psql -U postgres -d primoria_restore \
  -v ON_ERROR_STOP=1 -Atc "select count(*) from public.media_assets where storage_path is not null")"
if [[ -n "${PRIMORIA_RESTORE_MEDIA_PATHS:-}" ]]; then
  docker exec -e PGPASSWORD="$PASSWORD" "$CONTAINER" psql -U postgres -d primoria_restore -v ON_ERROR_STOP=1 -Atc "
    select coalesce(json_agg(json_build_object('path', storage_path, 'size', byte_length) order by storage_path), '[]')
    from public.media_assets where storage_path is not null
  " >"$PRIMORIA_RESTORE_MEDIA_PATHS"
fi

printf '{"status":"ok","backup":"%s","tablesChecked":%d,"relationsChecked":2,"mediaReferenced":%d,"durationSeconds":%d,"rtoHours":4}\n' \
  "$KEY" "$(( ${#PUBLIC_TABLES[@]} + ${#AGENT_TABLES[@]} ))" "$MEDIA_REFERENCED" "$(( $(date +%s) - STARTED_AT ))"
