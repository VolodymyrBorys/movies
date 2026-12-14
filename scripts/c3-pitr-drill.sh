#!/usr/bin/env bash
# C3 — PITR drill (2026-12-14; guide: docs/backup-restore.md §3–4, results: docs/progress/backup.md).
# Run by the owner from the repo root, with PGBACKREST_CONFIG exported:
#
#   MODE=pgbackrest bash scripts/c3-pitr-drill.sh      # restore with `pgbackrest restore --type=time`
#   MODE=native     bash scripts/c3-pitr-drill.sh      # pg_basebackup -Fp + recovery.signal + restore_command
#   KEEP=1 MODE=…   bash …                             # leave the restored cluster running on :5440
#
# Steps:
#   0. (native only) plain base backup of the primary → ~/pg-backup/c3-native-<ts> (~1 GB, ~14 s)
#   1. on the PRIMARY, database `pitr_drill` only (dropped and recreated; `nebula` is never
#      touched): table `important` with 10 000 rows → WAL switch → T = now() → 2 s → "accident"
#      DROP TABLE important → WAL switch → wait until that segment is archived
#   2. restore a COPY of the cluster to $RESTORE, recovery target T, pause at the end,
#      archive_mode off, port 5440
#   3. measure: file restore time, start → replay paused time, total (RTO for this cluster)
#   4. check: a read while paused (blocked by the replayed lock of the DROP — see step 4),
#      then promote and check `important` exists on :5440 with 10 000 rows (gone on the primary)
#   5. stop :5440 and delete $RESTORE (unless KEEP=1)
#
# Guards: refuses to run if $RESTORE is non-empty, if anything answers on :5440, or if
# $RESTORE points into the primary's data directory. Never stops or restarts the primary.
# Side effects on the primary: database pitr_drill (drop + create, ~1 MB), 2 WAL switches
# (2 extra archived segments). Disk: $RESTORE ≈ 1.3 GB during the drill.
set -euo pipefail
export LC_ALL=C

MODE="${MODE:-}"
[[ "$MODE" == pgbackrest || "$MODE" == native ]] || { echo "set MODE=pgbackrest or MODE=native" >&2; exit 1; }
: "${PGBACKREST_CONFIG:?export PGBACKREST_CONFIG (path to pgbackrest.conf)}"
[[ -f scripts/c3-pitr-drill.sh ]] || { echo "run from the repo root" >&2; exit 1; }
for bin in psql pg_ctl pg_isready pg_basebackup pgbackrest perl; do
  command -v "$bin" >/dev/null || { echo "$bin not found" >&2; exit 1; }
done

PRIMARY_PORT="${PRIMARY_PORT:-5432}"
PORT=5440
STANZA=demo
PRIMARY_DATA="$(psql -p "$PRIMARY_PORT" -d postgres -XAtc 'SHOW data_directory')"
RESTORE="${RESTORE:-$HOME/pg-restore/5440}"
TS="$(date +%Y%m%dT%H%M%S)"
OUT="docs/perf/runs/c3-pitr-$MODE-$TS.txt"
ROWS=10000

ms() { perl -MTime::HiRes=time -e 'printf "%d\n", time*1000'; }
p() { psql -p "$PRIMARY_PORT" -XAtq "$@"; }
r() { psql -p "$PORT" -XAtq "$@"; }

mkdir -p docs/perf/runs
exec > >(tee "$OUT") 2>&1
echo "C3 PITR drill · mode $MODE · $(date '+%F %T %z') · primary :$PRIMARY_PORT ($PRIMARY_DATA) · restore → $RESTORE :$PORT"

# --- guards ---------------------------------------------------------------------------------
case "$RESTORE/" in
  "$PRIMARY_DATA"/*|"$PRIMARY_DATA/") echo "ABORT: RESTORE is inside the primary's data directory" >&2; exit 1 ;;
esac
if pg_isready -q -p "$PORT"; then echo "ABORT: something already answers on :$PORT" >&2; exit 1; fi
if [[ -e "$RESTORE" && -n "$(ls -A "$RESTORE" 2>/dev/null)" ]]; then
  echo "ABORT: $RESTORE is not empty (a previous drill?) — check and remove it yourself" >&2; exit 1
fi

# --- 0. native: a plain base backup taken BEFORE T ------------------------------------------
if [[ "$MODE" == native ]]; then
  BASE="$HOME/pg-backup/c3-native-$TS"
  mkdir -p "$HOME/pg-backup"
  t=$(ms)
  pg_basebackup -p "$PRIMARY_PORT" -D "$BASE" -Fp -X stream --checkpoint=fast
  echo "0. base backup (plain) → $BASE in $(( $(ms) - t )) ms, $(du -sh "$BASE" | cut -f1)"
  pg_verifybackup -q "$BASE" && echo "   pg_verifybackup: OK"
fi

# --- 1. data, T, accident -------------------------------------------------------------------
p -d postgres -c "DROP DATABASE IF EXISTS pitr_drill" -c "CREATE DATABASE pitr_drill"
p -d pitr_drill -c "CREATE TABLE important AS SELECT g AS id, md5(g::text) AS v FROM generate_series(1, $ROWS) g"
p -d pitr_drill -c "SELECT pg_switch_wal()" >/dev/null
sleep 2
T="$(p -d pitr_drill -c "SELECT now()")"
sleep 2
p -d pitr_drill -c "DROP TABLE important"
DROP_SEG="$(p -d pitr_drill -c "SELECT pg_walfile_name(pg_switch_wal())")"
echo "1. T = $T · DROP TABLE important done · its WAL segment $DROP_SEG"

# The restore needs WAL past T (the first commit after T stops replay): wait for the archive.
t=$(ms)
until [[ ! "$(p -d postgres -c "SELECT coalesce(last_archived_wal, '')  FROM pg_stat_archiver")" < "$DROP_SEG" ]]; do
  (( $(ms) - t > 120000 )) && { echo "ABORT: $DROP_SEG not archived after 120 s (pg_stat_archiver)" >&2; exit 1; }
  sleep 1
done
echo "   archived up to $DROP_SEG after $(( $(ms) - t )) ms"
echo "   on the primary now: $(p -d pitr_drill -c "SELECT count(*) FROM pg_tables WHERE tablename = 'important'") table(s) named important"

# --- 2. restore -----------------------------------------------------------------------------
mkdir -p "$RESTORE" && chmod 700 "$RESTORE"
t_restore=$(ms)
if [[ "$MODE" == pgbackrest ]]; then
  pgbackrest --stanza="$STANZA" restore --pg1-path="$RESTORE" --type=time --target="$T" \
    --target-action=pause --archive-mode=off --log-level-console=warn
else
  cp -R "$BASE"/. "$RESTORE"/
  cat >> "$RESTORE/postgresql.auto.conf" <<EOF
# --- C3 PITR drill $TS ---
archive_mode = off
restore_command = 'pgbackrest --config=$PGBACKREST_CONFIG --stanza=$STANZA --pg1-path=$RESTORE archive-get %f "%p"'
recovery_target_time = '$T'
recovery_target_action = 'pause'
EOF
  touch "$RESTORE/recovery.signal"
fi
files_ms=$(( $(ms) - t_restore ))
echo "2. files restored in $files_ms ms ($(du -sh "$RESTORE" | cut -f1))"

# --- 3. start, replay to T ------------------------------------------------------------------
t_start=$(ms)
if ! pg_ctl -D "$RESTORE" -o "-p $PORT" -l "$RESTORE/restore.log" -w -t 600 start >/dev/null; then
  echo "ABORT: the restored cluster did not start — last log lines:" >&2
  tail -n 30 "$RESTORE/restore.log" >&2
  exit 1
fi
until [[ "$(r -d postgres -c "SELECT pg_is_wal_replay_paused()" 2>/dev/null)" == t ]]; do
  if ! pg_isready -q -p "$PORT"; then echo "ABORT: :$PORT went away — log:" >&2; tail -n 30 "$RESTORE/restore.log" >&2; exit 1; fi
  (( $(ms) - t_start > 600000 )) && { echo "ABORT: replay not paused after 600 s" >&2; tail -n 30 "$RESTORE/restore.log" >&2; exit 1; }
  sleep 0.5
done
replay_ms=$(( $(ms) - t_start ))
echo "3. start → replay paused at the target in $replay_ms ms · RTO (files + replay) = $(( files_ms + replay_ms )) ms"
echo "   last replayed commit: $(r -d postgres -c "SELECT pg_last_xact_replay_timestamp()") (T = $T)"
echo "   WAL segments fetched from the archive: $(grep -c 'restored log file' "$RESTORE/restore.log" || true)"
grep -E "recovery stopping|consistent recovery state|recovery has paused|pausing at the end" "$RESTORE/restore.log" | sed 's/^/   log: /' || true

# --- 4. check -------------------------------------------------------------------------------
# Found in run 1 (2026-12-14): replay stops at the first COMMIT after T, but the WAL records
# before that commit are already replayed — incl. the AccessExclusiveLock of the DROP. While
# paused, the startup process holds that lock for the never-committed transaction, so a read
# of `important` waits forever. Show it with a lock_timeout, then end recovery (promote: the
# open transaction is rolled back, the lock goes away) and read again.
paused_read="$(PGOPTIONS='-c lock_timeout=2s' r -d pitr_drill -c "SELECT count(*) FROM important" 2>&1 || true)"
echo "4. read while paused: ${paused_read//$'\n'/ }"
r -d postgres -c "SELECT l.mode || ' held by ' || coalesce(a.backend_type, 'pid ' || l.pid) FROM pg_locks l
  LEFT JOIN pg_stat_activity a USING (pid) WHERE l.locktype = 'relation' AND l.granted
  AND l.mode = 'AccessExclusiveLock' AND l.database = (SELECT oid FROM pg_database WHERE datname = 'pitr_drill')" \
  | sed 's/^/   lock on the restored copy: /'
t=$(ms)
r -d postgres -c "SELECT pg_wal_replay_resume()" >/dev/null
until [[ "$(r -d postgres -c "SELECT pg_is_in_recovery()" 2>/dev/null)" == f ]]; do
  (( $(ms) - t > 60000 )) && { echo "ABORT: still in recovery 60 s after resume" >&2; exit 1; }
  sleep 0.2
done
echo "   promoted (recovery ended, new timeline) in $(( $(ms) - t )) ms"
count="$(PGOPTIONS='-c lock_timeout=5s' r -d pitr_drill -c "SELECT count(*) FROM important" 2>/dev/null || echo missing)"
if [[ "$count" == "$ROWS" ]]; then
  echo "4. PASS: important has $count rows on :$PORT (dropped on the primary)"
  result=0
else
  echo "4. FAIL: important on :$PORT → $count (expected $ROWS)"
  result=1
fi

# --- 5. cleanup -----------------------------------------------------------------------------
if [[ "${KEEP:-}" == 1 ]]; then
  echo "5. KEEP=1: still running on :$PORT. Stop and remove when done:"
  echo "   pg_ctl -D $RESTORE stop -m fast && rm -rf $RESTORE"
else
  pg_ctl -D "$RESTORE" stop -m fast >/dev/null
  rm -rf "$RESTORE"
  echo "5. :$PORT stopped, $RESTORE removed"
fi
[[ "$MODE" == native ]] && echo "   native base backup kept: $BASE (remove when no longer needed)"
echo "summary → $OUT"
exit "$result"
