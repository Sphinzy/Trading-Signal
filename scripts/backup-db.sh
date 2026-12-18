#!/usr/bin/env bash
set -euo pipefail

# Safe nightly SQLite backup using VACUUM INTO (works while WAL database is live).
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

node -e "const { DatabaseSync } = require('node:sqlite'); const db = new DatabaseSync(process.argv[1], { readOnly: true }); db.exec(\"VACUUM INTO '\" + process.argv[2].replace(/'/g, \"''\") + \"'\"); db.close();" "$DB_PATH" "$DEST"
gzip -f "$DEST"
find "$BACKUP_DIR" -name 'ict-bot-*.sqlite.gz' -mtime +"$RETENTION_DAYS" -delete
echo "Backup saved: ${DEST}.gz"
