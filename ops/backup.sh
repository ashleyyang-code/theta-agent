#!/bin/zsh
# Nightly backup: SQLite .backup plus the SOUL files, 14-day retention.
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
DATA="${DATA_DIR:-$ROOT/data}"
OUT="$DATA/backups"
STAMP="$(date +%Y%m%d-%H%M%S)"
DB="$DATA/theta.db"

mkdir -p "$OUT"
if [ ! -f "$DB" ]; then
  echo "backup: no database at $DB" >&2
  exit 1
fi

sqlite3 "$DB" ".backup '$OUT/theta-$STAMP.db'"
if [ -d "$DATA/souls" ]; then
  tar -czf "$OUT/souls-$STAMP.tar.gz" -C "$DATA" souls
fi
find "$OUT" -type f -mtime +14 -delete

echo "backup: theta-$STAMP.db and souls-$STAMP.tar.gz in $OUT"
