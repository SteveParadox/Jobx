#!/bin/sh
set -eu
umask 077
cd "$(dirname "$0")/.."
mkdir -p backups
backup="backups/jobx-$(date -u +%Y%m%dT%H%M%SZ)-$$.dump"
partial="$backup.partial"
trap 'rm -f "$partial"' EXIT HUP INT TERM
docker compose --env-file .env.production -f compose.production.yaml exec -T postgres \
  pg_dump -U jobx -d jobx --format=custom > "$partial"
docker compose --env-file .env.production -f compose.production.yaml exec -T postgres \
  pg_restore --list < "$partial" > /dev/null
mv "$partial" "$backup"
printf 'Database backup created: %s\n' "$backup"
