#!/bin/sh
# Nightly MySQL backup (FR-SET-3). Keeps the newest 14 gzip dumps.
# Cron: 40 3 * * * /home/USER/mailer/bin/backup.sh >> /home/USER/mailer/logs/cron.log 2>&1
set -eu

APP_DIR="$(cd "$(dirname "$0")/.." && pwd)"

# Load DB_* and BACKUP_DIR from ~/.mailer.env (production) and the app's .env
# (development), without overriding values already in the environment.
for ENV_FILE in "${MAILER_ENV_FILE:-$HOME/.mailer.env}" "$APP_DIR/.env"; do
  [ -f "$ENV_FILE" ] || continue
  while IFS='=' read -r key value; do
    case "$key" in
      DB_HOST|DB_PORT|DB_NAME|DB_USER|DB_PASS|DB_PASSWORD|BACKUP_DIR)
        eval "current=\${$key:-}"
        if [ -z "$current" ]; then
          value=$(printf '%s' "$value" | sed -e 's/^"//' -e 's/"$//' -e "s/^'//" -e "s/'$//")
          export "$key=$value"
        fi
        ;;
    esac
  done < "$ENV_FILE"
done
DB_PASS="${DB_PASS:-${DB_PASSWORD:-}}"

: "${DB_NAME:?DB_NAME is not set}"
: "${DB_USER:?DB_USER is not set}"
DB_HOST="${DB_HOST:-localhost}"
DB_PORT="${DB_PORT:-3306}"
BACKUP_DIR="${BACKUP_DIR:-$APP_DIR/backups}"
case "$BACKUP_DIR" in /*) ;; *) BACKUP_DIR="$APP_DIR/${BACKUP_DIR#./}" ;; esac

mkdir -p "$BACKUP_DIR"
chmod 700 "$BACKUP_DIR"
STAMP=$(date +%Y%m%d-%H%M%S)
OUT="$BACKUP_DIR/mailer-$STAMP.sql.gz"

# Password via a temporary defaults file so it never appears in the process list.
CNF=$(mktemp)
trap 'rm -f "$CNF"' EXIT
chmod 600 "$CNF"
printf '[client]\nuser=%s\npassword=%s\nhost=%s\nport=%s\n' "$DB_USER" "${DB_PASS:-}" "$DB_HOST" "$DB_PORT" > "$CNF"

mysqldump --defaults-extra-file="$CNF" --single-transaction --quick --routines --no-tablespaces "$DB_NAME" | gzip -9 > "$OUT"
chmod 600 "$OUT"
echo "$(date -u +%FT%TZ) backup written: $OUT ($(du -h "$OUT" | cut -f1))"

# Retention: keep newest 14
ls -1t "$BACKUP_DIR"/mailer-*.sql.gz 2>/dev/null | tail -n +15 | while read -r old; do rm -f "$old"; done
