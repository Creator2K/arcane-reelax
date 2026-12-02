#!/usr/bin/env bash
# Arcane Reelax 数据库备份，默认保留 14 天
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
APP_DIR="${REELAX_APP_DIR:-$(cd "$SCRIPT_DIR/.." && pwd)}"
ENV_FILE="${REELAX_ENV_FILE:-$APP_DIR/.env}"
DIR="${REELAX_BACKUP_DIR:-/var/backups/reelax}"
KEEP_DAYS="${REELAX_BACKUP_KEEP_DAYS:-14}"

if [[ ! -f "$ENV_FILE" ]]; then
  echo "未找到环境变量文件：$ENV_FILE（可通过 REELAX_ENV_FILE 指定）" >&2
  exit 1
fi

DATABASE_URL="$(sed -n 's/^DATABASE_URL=//p' "$ENV_FILE" | head -n 1 | tr -d '\r' | sed 's/^"//;s/"$//')"
if [[ -z "$DATABASE_URL" ]]; then
  echo "在 $ENV_FILE 中未找到 DATABASE_URL" >&2
  exit 1
fi

mkdir -p "$DIR"
FILE="$DIR/reelax-$(date +%Y%m%d-%H%M%S).dump"
pg_dump "$DATABASE_URL" -Fc -Z 6 -f "$FILE.part"
mv "$FILE.part" "$FILE"

# 验证备份可读（只列目录，不还原）
pg_restore -l "$FILE" >/dev/null
echo "备份完成：$FILE（$(du -h "$FILE" | cut -f1)）"
find "$DIR" -name 'reelax-*.dump' -mtime +"$KEEP_DAYS" -delete
