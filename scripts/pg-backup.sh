#!/usr/bin/env bash
# Encrypted off-site backup of the Supabase database (Supabase Free keeps no
# downloadable backups). Runs from any machine with Docker; pg_dump runs in a
# container whose major version matches the server's.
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

# The Session pooler or a direct connection (pg_dump needs a session; the
# Transaction pooler on 6543 cannot serve it), as the migration role.
BACKUP_DATABASE_URL="${BACKUP_DATABASE_URL:-${DATABASE_MIGRATION_URL:-}}"
: "${BACKUP_DATABASE_URL:?BACKUP_DATABASE_URL or DATABASE_MIGRATION_URL is required}"
if [[ "$BACKUP_DATABASE_URL" == *":6543/"* ]]; then
  echo '{"status":"failed","reason":"transaction_pooler_url"}' >&2
  exit 1
fi

# PRIMORIA_BACKUP_LOCAL_ONLY=1 keeps the dump on this machine only (a
# one-off backup before a migration); otherwise it is uploaded and verified.
LOCAL_ONLY="${PRIMORIA_BACKUP_LOCAL_ONLY:-0}"
if [[ "$LOCAL_ONLY" != "1" ]]; then
  : "${COS_ENDPOINT_URL:?COS_ENDPOINT_URL is required}"
  : "${COS_REGION:?COS_REGION is required}"
  : "${COS_BUCKET:?COS_BUCKET is required}"
  : "${COS_ACCESS_KEY_ID:?COS_ACCESS_KEY_ID is required}"
  : "${COS_SECRET_ACCESS_KEY:?COS_SECRET_ACCESS_KEY is required}"
fi

# libpq in the container verifies the server against this CA (the URL's
# sslmode=verify-full needs it; Supabase's pooler is signed by its own root).
CA_FILE="${PRIMORIA_DB_CA_FILE:-${DATABASE_SSL_CA_FILE:-$REPO_DIR/docker/certs/supabase-prod-ca-2021.crt}}"
if [[ ! -s "$CA_FILE" ]]; then
  echo '{"status":"failed","reason":"database_ca_missing"}' >&2
  exit 1
fi

BACKUP_DIR="${PRIMORIA_BACKUP_DIR:-/var/backups/primoria}"
KEEP_DAYS="${PRIMORIA_BACKUP_KEEP_DAYS:-14}"
COS_PREFIX="${COS_PREFIX:-primoria/postgres}"
COS_SSE="${COS_SSE:-AES256}"
AWS_CLI_IMAGE="${PRIMORIA_AWS_CLI_IMAGE:-amazon/aws-cli:2.27.49}"
PG_IMAGE="${PRIMORIA_PG_IMAGE:-postgres:17-alpine}"
STAMP="$(date -u +%Y%m%d-%H%M%S)"
OUT="$BACKUP_DIR/primoria-$STAMP.dump"
CHECKSUM="$OUT.sha256"
TMP="$OUT.tmp"
REMOTE_CHECKSUM="$OUT.remote.sha256"
REMOTE_KEY="$COS_PREFIX/$(basename "$OUT")"

aws_cli() {
  docker run --rm \
    -e AWS_ACCESS_KEY_ID="$COS_ACCESS_KEY_ID" \
    -e AWS_SECRET_ACCESS_KEY="$COS_SECRET_ACCESS_KEY" \
    -e AWS_DEFAULT_REGION="$COS_REGION" \
    -v "$BACKUP_DIR:/backups:ro" \
    "$AWS_CLI_IMAGE" --endpoint-url "$COS_ENDPOINT_URL" "$@"
}

mkdir -p "$BACKUP_DIR"
trap 'rm -f "$TMP" "$REMOTE_CHECKSUM"' EXIT
# Only the application's schemas (drizzle holds the migration ledger a
# restored database needs to keep migrating): Supabase owns auth, storage,
# realtime and the extension schemas, and restores them itself.
# A URL without sslmode still verifies the server (a URL's sslmode wins).
docker run --rm -e PGSSLMODE=verify-full -e PGSSLROOTCERT=/certs/root.crt \
  -v "$CA_FILE:/certs/root.crt:ro" \
  -e BACKUP_DATABASE_URL="$BACKUP_DATABASE_URL" "$PG_IMAGE" \
  sh -c 'exec pg_dump "$BACKUP_DATABASE_URL" --format=custom --no-owner --no-privileges \
    --schema=public --schema=agent_runtime --schema=drizzle --extension=vector' > "$TMP"
test -s "$TMP"
mv "$TMP" "$OUT"
sha256sum "$OUT" | sed "s|$OUT|$(basename "$OUT")|" > "$CHECKSUM"

if [[ "$LOCAL_ONLY" == "1" ]]; then
  printf '{"status":"ok","backup":"%s","remote":null}\n' "$OUT"
  exit 0
fi

aws_cli s3 cp "/backups/$(basename "$OUT")" "s3://$COS_BUCKET/$REMOTE_KEY" --sse "$COS_SSE" --only-show-errors
aws_cli s3 cp "/backups/$(basename "$CHECKSUM")" "s3://$COS_BUCKET/$REMOTE_KEY.sha256" --sse "$COS_SSE" --only-show-errors
aws_cli s3 cp "s3://$COS_BUCKET/$REMOTE_KEY.sha256" - --only-show-errors > "$REMOTE_CHECKSUM"
cmp -s "$CHECKSUM" "$REMOTE_CHECKSUM"

find "$BACKUP_DIR" -name 'primoria-*.dump' -mtime +"$KEEP_DAYS" -delete
find "$BACKUP_DIR" -name 'primoria-*.dump.sha256' -mtime +"$KEEP_DAYS" -delete
printf '{"status":"ok","backup":"%s","remote":"s3://%s/%s","rpoHours":24}\n' \
  "$OUT" "$COS_BUCKET" "$REMOTE_KEY"
