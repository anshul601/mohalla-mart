#!/bin/sh
# Daily dump -> gzip -> optional S3 copy -> 14-day local retention -> ping a dead-man's-switch URL.
while true; do
  F=/backups/mohalla-$(date +%Y%m%d-%H%M).sql.gz
  if pg_dump "$DATABASE_URL" -f /tmp/d.sql && gzip -c /tmp/d.sql > "$F" && [ -s "$F" ]; then
    [ -n "${BACKUP_S3_URI:-}" ] && aws s3 cp "$F" "$BACKUP_S3_URI/" ${S3_ENDPOINT:+--endpoint-url "$S3_ENDPOINT"}
    find /backups -name 'mohalla-*.sql.gz' -mtime +14 -delete
    [ -n "${BACKUP_PING_URL:-}" ] && wget -qO- "$BACKUP_PING_URL" >/dev/null
    echo "backup ok: $F"
  else
    echo "backup FAILED"; rm -f "$F"
    [ -n "${BACKUP_PING_URL:-}" ] && wget -qO- "$BACKUP_PING_URL/fail" >/dev/null
  fi
  rm -f /tmp/d.sql; sleep 86400
done
