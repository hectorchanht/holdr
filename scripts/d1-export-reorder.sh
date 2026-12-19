#!/usr/bin/env bash
# Reorder a `wrangler d1 export` dump so it loads into a local D1: the export
# can create and fill child tables before the "User" table they reference,
# which local D1 rejects ("no such table: main.User"), and it ignores
# PRAGMA foreign_keys=OFF. sqlite3 (FK checks off by default) loads the dump,
# then we emit: all schema, then "User" rows, then every other table's rows.
# Usage: scripts/d1-export-reorder.sh prod.sql > load.sql
set -euo pipefail
src=$1
db=$(mktemp -d)/copy.db
sqlite3 "$db" < "$src"
sqlite3 "$db" .schema | grep -v -E '^CREATE TABLE (sqlite_|_cf_)'
tables=$(sqlite3 "$db" "SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' AND name NOT LIKE '_cf_%' ORDER BY (name <> 'User'), name")
for t in $tables; do
  sqlite3 "$db" ".dump --data-only \"$t\""
done | grep -v -E '^(BEGIN TRANSACTION|COMMIT|PRAGMA foreign_keys)'
rm -rf "$(dirname "$db")"
