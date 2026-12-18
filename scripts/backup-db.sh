#!/usr/bin/env bash
set -euo pipefail

# Safe nightly backup of JSON storage files (signals.json and state.json).
# Example cron (02:15 UTC):
#   15 2 * * * /opt/ict-telegram-signal-bot/scripts/backup-db.sh

DATA_DIR="${DATA_DIR:-/opt/ict-telegram-signal-bot/data}"
BACKUP_DIR="${BACKUP_DIR:-/opt/ict-telegram-signal-bot/data/backups}"
RETENTION_DAYS="${RETENTION_DAYS:-14}"

if [ ! -f "$DATA_DIR/signals.json" ] && [ ! -f "$DATA_DIR/state.json" ]; then
  echo "No JSON storage files found in $DATA_DIR"
  exit 0
fi

mkdir -p "$BACKUP_DIR"
STAMP="$(date -u +%Y%m%dT%H%M%SZ)"
DEST="$BACKUP_DIR/ict-bot-${STAMP}.tar.gz"

FILES=()
[ -f "$DATA_DIR/signals.json" ] && FILES+=("signals.json")
[ -f "$DATA_DIR/state.json" ] && FILES+=("state.json")

tar -czf "$DEST" -C "$DATA_DIR" "${FILES[@]}"
find "$BACKUP_DIR" -name 'ict-bot-*.tar.gz' -mtime +"$RETENTION_DAYS" -delete
echo "Backup saved: $DEST"
