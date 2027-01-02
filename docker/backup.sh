#!/bin/sh
set -eu
umask 077

STOP=0
trap 'STOP=1; echo "[$(date -Iseconds)] Received shutdown signal, exiting..."; exit 0' TERM INT

mkdir -p /backups

while [ "$STOP" -eq 0 ]; do
  echo "[$(date -Iseconds)] Starting backup..."
  FILENAME="sipwise_$(date +%Y%m%d_%H%M%S).sql.gz"
  TMPFILE="/backups/.${FILENAME}.tmp"

  if pg_dump -U sipwise -h pg sipwise | gzip > "$TMPFILE" && [ -s "$TMPFILE" ] && gunzip -t "$TMPFILE" 2>/dev/null; then
    mv "$TMPFILE" "/backups/$FILENAME"
    date +%s > /backups/.last_backup_ok

    if [ -n "${S3_BACKUP_BUCKET:-}" ]; then
      aws s3 cp "/backups/$FILENAME" "s3://${S3_BACKUP_BUCKET}/" --sse AES256 || \
        echo "[$(date -Iseconds)] WARNING: S3 upload failed!"
    fi

    # Only prune old backups AFTER a verified backup succeeded (always keep at least 3 newest)
    BACKUP_COUNT=$(find /backups -maxdepth 1 -name 'sipwise_*.sql.gz' | wc -l)
    if [ "$BACKUP_COUNT" -gt 3 ]; then
      find /backups -maxdepth 1 -name 'sipwise_*.sql.gz' -mtime +30 -delete
    fi
    echo "[$(date -Iseconds)] Backup $FILENAME completed successfully."
  else
    rm -f "$TMPFILE"
    echo "[$(date -Iseconds)] ERROR: Backup dump or integrity check failed! Preserving existing backups."
  fi

  echo "[$(date -Iseconds)] Next backup in 24h."
  sleep 86400 &
  wait $! || true
done
