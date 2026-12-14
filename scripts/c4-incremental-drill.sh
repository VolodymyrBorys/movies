#!/usr/bin/env bash
# C4 — PostgreSQL 17 incremental backups vs pgBackRest incr (2026-12-14; results:
# docs/progress/backup.md → C4). Run by the owner from the repo root, PGBACKREST_CONFIG exported:
#
#   bash scripts/c4-incremental-drill.sh
#
# Steps:
#   0. summarize_wal: if off → ALTER SYSTEM SET summarize_wal = on + reload (no restart; stays on:
#      the summarizer writes pg_wal/summaries, kept wal_summary_keep_time = 10 days)
#   1. database pitr_drill: table c4_data, ROWS rows (~70 B each) — data that exists in the full
#   2. FULL plain base backup      → $DIR/full          (native)  +  pgbackrest incr (baseline)
#   3. change a SMALL part: UPDATE the first CHANGE_ROWS rows (a contiguous range of pages) and
#      INSERT CHANGE_ROWS new ones — the rest of the 1 GB cluster is untouched
#   4. INCREMENTAL plain backup     → $DIR/incr1         (--incremental=full/backup_manifest)
#      + pgbackrest --type=incr  (file-level by default: a changed relation file is copied whole)
#   5. pg_combinebackup full incr1 → $DIR/combined, pg_verifybackup
#   6. start a COPY of combined on :5440 (no recovery target: consistent at the incr's end) and
#      check the changed rows are there; stop, remove the copy
#
# Side effects on the primary: summarize_wal on (if it was off); database pitr_drill gets table
# c4_data (dropped and recreated). Disk: $DIR ≈ 2.2 GB (full + combined) — kept for inspection,
# remove it yourself. pgBackRest repo: one more incr backup (two, with the baseline).
set -euo pipefail
export LC_ALL=C

: "${PGBACKREST_CONFIG:?export PGBACKREST_CONFIG (path to pgbackrest.conf)}"
[[ -f scripts/c4-incremental-drill.sh ]] || { echo "run from the repo root" >&2; exit 1; }
for bin in psql pg_ctl pg_isready pg_basebackup pg_combinebackup pg_verifybackup pgbackrest perl; do
  command -v "$bin" >/dev/null || { echo "$bin not found" >&2; exit 1; }
done

PORT_PRIMARY="${PGPORT_PRIMARY:-5432}"
PORT=5440
ROWS="${ROWS:-2000000}"
CHANGE_ROWS="${CHANGE_ROWS:-50000}"
TS="$(date +%Y%m%dT%H%M%S)"
DIR="$HOME/pg-backup/c4-$TS"
RESTORE="$HOME/pg-restore/5440"
OUT="docs/perf/runs/c4-incremental-$TS.txt"

ms() { perl -MTime::HiRes=time -e 'printf "%d\n", time*1000'; }
p() { psql -p "$PORT_PRIMARY" -XAtq "$@"; }
size() { du -sh "$1" | cut -f1; }
pgbr_last() {  # "<label> · backup size <x> · repo <y>" of the newest pgBackRest backup
  pgbackrest --stanza=demo info | awk '
    /backup: / { label = $NF }
    /database size:/ { dbs = $0 }
    /repo1: backup set size/ { repo = $0 }
    END { sub(/^ +/, "", dbs); sub(/^ +/, "", repo); print label " · " dbs " · " repo }'
}

mkdir -p docs/perf/runs "$HOME/pg-backup"
exec > >(tee "$OUT") 2>&1
echo "C4 incremental drill · $(date '+%F %T %z') · primary :$PORT_PRIMARY · $ROWS rows, change $CHANGE_ROWS · → $DIR"

# --- guards -----------------------------------------------------------------------------------
if pg_isready -q -p "$PORT"; then echo "ABORT: something answers on :$PORT" >&2; exit 1; fi
if [[ -e "$RESTORE" && -n "$(ls -A "$RESTORE" 2>/dev/null)" ]]; then
  echo "ABORT: $RESTORE is not empty — remove it yourself" >&2; exit 1
fi

# --- 0. WAL summarization ---------------------------------------------------------------------
if [[ "$(p -d postgres -c "SHOW summarize_wal")" != on ]]; then
  p -d postgres -c "ALTER SYSTEM SET summarize_wal = on" -c "SELECT pg_reload_conf()" >/dev/null
  sleep 2
  echo "0. summarize_wal turned ON (ALTER SYSTEM + reload): $(p -d postgres -c "SHOW summarize_wal")"
else
  echo "0. summarize_wal already on"
fi

# --- 1. data ----------------------------------------------------------------------------------
p -d postgres -c "SELECT 1 FROM pg_database WHERE datname = 'pitr_drill'" | grep -q 1 || p -d postgres -c "CREATE DATABASE pitr_drill"
t=$(ms)
p -d pitr_drill -c "DROP TABLE IF EXISTS c4_data" \
  -c "CREATE TABLE c4_data (id bigint PRIMARY KEY, v text, changed boolean NOT NULL DEFAULT false)" \
  -c "INSERT INTO c4_data (id, v) SELECT g, md5(g::text) FROM generate_series(1, $ROWS) g" \
  -c "CHECKPOINT"
echo "1. c4_data: $ROWS rows, $(p -d pitr_drill -c "SELECT pg_size_pretty(pg_total_relation_size('c4_data'))") in $(( $(ms) - t )) ms"

# --- 2. full backups --------------------------------------------------------------------------
t=$(ms)
pg_basebackup -p "$PORT_PRIMARY" -D "$DIR/full" -Fp -X stream --checkpoint=fast
echo "2. native FULL in $(( $(ms) - t )) ms, $(size "$DIR/full")"
t=$(ms)
pgbackrest --stanza=demo --type=incr backup --log-level-console=warn
echo "   pgBackRest incr (baseline before the change) in $(( $(ms) - t )) ms: $(pgbr_last)"

# --- 3. a small change ------------------------------------------------------------------------
p -d pitr_drill -c "UPDATE c4_data SET v = md5(v), changed = true WHERE id <= $CHANGE_ROWS" \
  -c "INSERT INTO c4_data (id, v, changed) SELECT g, md5(g::text), true FROM generate_series($ROWS + 1, $ROWS + $CHANGE_ROWS) g" \
  -c "CHECKPOINT"
expected="$(p -d pitr_drill -c "SELECT count(*) FROM c4_data WHERE changed")"
echo "3. changed: $expected rows (UPDATE of ids 1..$CHANGE_ROWS + INSERT of $CHANGE_ROWS) — about $(( 100 * 2 * CHANGE_ROWS / ROWS ))% of c4_data"

# --- 4. incremental backups -------------------------------------------------------------------
t=$(ms)
pg_basebackup -p "$PORT_PRIMARY" -D "$DIR/incr1" -Fp -X stream --checkpoint=fast --incremental="$DIR/full/backup_manifest"
echo "4. native INCREMENTAL in $(( $(ms) - t )) ms, $(size "$DIR/incr1")"
t=$(ms)
pgbackrest --stanza=demo --type=incr backup --log-level-console=warn
echo "   pgBackRest incr (after the change) in $(( $(ms) - t )) ms: $(pgbr_last)"

# --- 5. combine + verify ----------------------------------------------------------------------
t=$(ms)
pg_combinebackup "$DIR/full" "$DIR/incr1" -o "$DIR/combined"
echo "5. pg_combinebackup in $(( $(ms) - t )) ms, $(size "$DIR/combined")"
pg_verifybackup -q "$DIR/combined" && echo "   pg_verifybackup combined: OK"

# --- 6. start a copy of the combined backup ---------------------------------------------------
mkdir -p "$RESTORE" && chmod 700 "$RESTORE"
cp -R "$DIR/combined"/. "$RESTORE"/
printf '\n# --- C4 drill %s ---\narchive_mode = off\n' "$TS" >> "$RESTORE/postgresql.auto.conf"
t=$(ms)
if ! pg_ctl -D "$RESTORE" -o "-p $PORT" -l "$RESTORE/restore.log" -w -t 300 start >/dev/null; then
  echo "ABORT: combined backup did not start — log:" >&2; tail -n 30 "$RESTORE/restore.log" >&2; exit 1
fi
echo "6. combined copy started on :$PORT in $(( $(ms) - t )) ms"
got="$(psql -p "$PORT" -XAtq -d pitr_drill -c "SELECT count(*) FROM c4_data WHERE changed")"
total="$(psql -p "$PORT" -XAtq -d pitr_drill -c "SELECT count(*) FROM c4_data")"
pg_ctl -D "$RESTORE" stop -m fast >/dev/null
rm -rf "$RESTORE"
if [[ "$got" == "$expected" && "$total" == "$(( ROWS + CHANGE_ROWS ))" ]]; then
  echo "   PASS: $got changed rows, $total total (the change made after the full is in the combined backup)"
  result=0
else
  echo "   FAIL: changed $got (expected $expected), total $total (expected $(( ROWS + CHANGE_ROWS )))"
  result=1
fi
echo "Backups kept for inspection: $DIR (full, incr1, combined) — remove when done: rm -rf $DIR"
echo "summary → $OUT"
exit "$result"
