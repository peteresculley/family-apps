#!/usr/bin/env bash
# Nightly backup of the database and uploads. Add to crontab on the VPS:
#   15 3 * * * /path/to/repo/deploy/backup.sh >> /var/log/messages-backup.log 2>&1
# Then copy $BACKUP_DIR off the server (rsync, restic, rclone to cloud storage...).
set -euo pipefail
cd "$(dirname "$0")/.."
BACKUP_DIR=${BACKUP_DIR:-$HOME/backups/messages}
STAMP=$(date +%F)
mkdir -p "$BACKUP_DIR"
# Online, consistent snapshot of the SQLite DB (safe while the app is running).
docker compose -f deploy/docker-compose.yml exec -T app node -e "
  const D=require('better-sqlite3'); new D('/data/messages.db',{readonly:true}).backup('/data/backup.db').then(()=>console.log('db ok'))"
tar -czf "$BACKUP_DIR/messages-$STAMP.tgz" -C data backup.db uploads
rm -f data/backup.db
find "$BACKUP_DIR" -name 'messages-*.tgz' -mtime +30 -delete
echo "backup written: $BACKUP_DIR/messages-$STAMP.tgz"
