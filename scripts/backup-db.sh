#!/usr/bin/env bash
set -euo pipefail

# Safe nightly SQLite backup (Database persists atomically via temp-file rename).
# Example cron (02:15 UTC):
#   15 2 * * * /opt/ict-telegram-signal-bot/scripts/backup-db.sh

DB_PATH="${DB_PATH:-/opt/ict-telegram-signal-bot/data/ict-bot.sqlite}"
BACKUP_DIR="${BACKUP_DIR:-/opt/ict-telegram-signal-bot/data/backups}"
RETENTION_DAYS="${RETENTION_DAYS:-14}"

if [ ! -f "$DB_PATH" ]; then
  echo "Database not found at $DB_PATH"
  exit 0
fi

mkdir -p "$BACKUP_DIR"
STAMP="$(date -u +%Y%m%dT%H%M%SZ)"
DEST="$BACKUP_DIR/ict-bot-${STAMP}.sqlite"

cp -p "$DB_PATH" "$DEST"
gzip -f "$DEST"
find "$BACKUP_DIR" -name 'ict-bot-*.sqlite.gz' -mtime +"$RETENTION_DAYS" -delete
echo "Backup saved: ${DEST}.gz"
