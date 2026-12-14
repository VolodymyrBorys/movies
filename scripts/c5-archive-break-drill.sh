#!/usr/bin/env bash
# C5 drill — broken WAL archiving (2026-12-14; rules: observability/prometheus/rules/postgres-archiving.rules.yml,
# runbooks: docs/progress/observability.md → PgWalArchivingFailing). Run by the owner from the repo root,
# with Prometheus (localhost:9090) running and the new rules loaded (curl -X POST localhost:9090/-/reload).
#
#   bash scripts/c5-archive-break-drill.sh               # BREAK_MIN=10 (the alert needs ≈ 8 min)
#
# What it does:
#   1. checks archive_command comes from postgresql.conf, NOT postgresql.auto.conf (restoring uses
#      ALTER SYSTEM RESET — which would delete a value that lives in postgresql.auto.conf)
#   2. ALTER SYSTEM SET archive_command = 'false' + pg_reload_conf()  (reload, no restart)
#   3. for BREAK_MIN minutes: writes a little WAL in database pitr_drill and switches the segment
#      every 30 s, so the archiver has something to fail on; prints pg_stat_archiver, the .ready
#      backlog, pg_wal size and the state of the PgWal* alerts in Prometheus
#   4. ALTER SYSTEM RESET archive_command + reload — ALWAYS, also on Ctrl-C / error (trap) — and
#      watches the backlog drain and the alert resolve (up to RECOVER_MIN)
#
# Effect on the primary while broken: no segment reaches the archive (the PITR window stops at
# the break), WAL piles up in pg_wal (a few segments here). After the reset the archiver pushes
# the waiting segments in order: no gap in the archive. Database pitr_drill gets a table c5_load.
set -uo pipefail
export LC_ALL=C

BREAK_MIN="${BREAK_MIN:-10}"
RECOVER_MIN="${RECOVER_MIN:-8}"
PORT="${PGPORT_PRIMARY:-5432}"
PROM="${PROM_URL:-http://localhost:9090}"
TS="$(date +%Y%m%dT%H%M%S)"
OUT="docs/perf/runs/c5-archive-drill-$TS.txt"

[[ -f scripts/c5-archive-break-drill.sh ]] || { echo "run from the repo root" >&2; exit 1; }
for bin in psql curl perl; do command -v "$bin" >/dev/null || { echo "$bin not found" >&2; exit 1; }; done

p() { psql -p "$PORT" -XAtq "$@"; }
alerts() {
  curl -s --max-time 3 "$PROM/api/v1/query" --data-urlencode 'query=ALERTS{alertname=~"PgWal.*"}' |
    perl -ne 'my @a = /"alertname":"([^"]+)","alertstate":"([^"]+)"/g; my @o; while (@a) { my ($n,$s) = splice(@a,0,2); push @o, "$n=$s" } print @o ? join(" ", @o) : "none"'
}
status() {
  local row
  row="$(p -d postgres -F ' ' -c "SELECT archived_count, failed_count, coalesce(last_failed_wal,'-'),
           (SELECT count(*) FROM pg_ls_archive_statusdir() WHERE name LIKE '%.ready'),
           pg_size_pretty((SELECT sum(size) FROM pg_ls_waldir()))
         FROM pg_stat_archiver")"
  read -r archived failed last_failed ready walsize <<<"$row"
  printf '%s  archived %s · failed %s (last %s) · .ready %s · pg_wal %s · alerts: %s\n' \
    "$(date +%T)" "$archived" "$failed" "$last_failed" "$ready" "$walsize" "$(alerts)"
}

mkdir -p docs/perf/runs
exec > >(tee "$OUT") 2>&1
echo "C5 archive-break drill · $(date '+%F %T %z') · primary :$PORT · break ${BREAK_MIN} min"

# --- 1. guard -------------------------------------------------------------------------------
src="$(p -d postgres -c "SELECT sourcefile FROM pg_settings WHERE name = 'archive_command'")"
cmd="$(p -d postgres -c "SHOW archive_command")"
echo "archive_command from: $src"
[[ "$src" == *postgresql.auto.conf ]] && { echo "ABORT: archive_command lives in postgresql.auto.conf — RESET would remove it; restore by hand instead" >&2; exit 1; }
[[ "$cmd" == *pgbackrest* ]] || { echo "ABORT: archive_command is not the pgBackRest one (already broken?)" >&2; exit 1; }
curl -s --max-time 3 "$PROM/-/ready" >/dev/null || { echo "ABORT: Prometheus not reachable at $PROM" >&2; exit 1; }
rules="$(curl -s --max-time 3 "$PROM/api/v1/rules" | grep -c 'PgWalArchivingFailing' || true)"
[[ "$rules" -ge 1 ]] || { echo "ABORT: rule PgWalArchivingFailing not loaded — curl -X POST $PROM/-/reload" >&2; exit 1; }
p -d pitr_drill -c "SELECT 1" >/dev/null 2>&1 || p -d postgres -c "CREATE DATABASE pitr_drill"
p -d pitr_drill -c "CREATE TABLE IF NOT EXISTS c5_load (id bigserial PRIMARY KEY, v text)"

restored=0
restore() {
  [[ "$restored" == 1 ]] && return
  restored=1
  p -d postgres -c "ALTER SYSTEM RESET archive_command" -c "SELECT pg_reload_conf()" >/dev/null
  sleep 1
  echo ">>> RESTORED archive_command: $(p -d postgres -c "SHOW archive_command" | cut -c1-60)…"
}
trap 'restore' EXIT
trap 'echo; echo "interrupted"; exit 130' INT TERM

status

# --- 2. break -------------------------------------------------------------------------------
p -d postgres -c "ALTER SYSTEM SET archive_command = 'false'" -c "SELECT pg_reload_conf()" >/dev/null
sleep 1
echo ">>> BROKEN at $(date +%T): archive_command = $(p -d postgres -c "SHOW archive_command")"

# --- 3. write WAL, watch --------------------------------------------------------------------
end=$(( $(date +%s) + BREAK_MIN * 60 ))
while (( $(date +%s) < end )); do
  p -d pitr_drill -c "INSERT INTO c5_load (v) SELECT md5(g::text) FROM generate_series(1, 1000) g" \
    -c "SELECT pg_switch_wal()" >/dev/null
  status
  sleep 30
done

# --- 4. restore, watch recovery -------------------------------------------------------------
restore
end=$(( $(date +%s) + RECOVER_MIN * 60 ))
while (( $(date +%s) < end )); do
  status
  [[ "$ready" == 0 && "$(alerts)" == none ]] && { echo ">>> backlog drained and no PgWal* alert active"; break; }
  sleep 15
done
echo "Next (owner): pgbackrest --stanza=demo check   # the archive accepts segments again"
echo "summary → $OUT"
