#!/usr/bin/env bash
# P3.6b/c drill — stale reads from a paused replica, with and without the list cache.
# Run by the owner from the repo root. Prerequisites: API on the host restarted with
# PG_REPLICA_* pointing at R1 (localhost:5433); psql reaches the primary and R1 as the
# current user (superuser: needed for pg_wal_replay_pause/resume).
#
#   bash scripts/p3-replica-lag-drill.sh 2>&1 | tee docs/perf/runs/p3-6b-replica-lag.txt
#
# Steps:
#   0. preflight: API ready, R1 is a standby and not paused, the API's read target is R1
#      (movies-api:read or, since P3.6e, movies-api:health-read in R1's pg_stat_activity —
#      with Redis up the read pool may never connect); movie A = newest movie
#      (first item of the list with sort=desc).
#   1. pause replay on R1 (trap: always resumed on exit, incl. Ctrl+C / error).
#   b. PATCH A (status unchanged → version +1); GET /v1/movies/A (primary) vs GET list with
#      an unused `limit` (cache miss → R1); PATCH with If-Match = the version from the list.
#      Lag snapshot on the primary (bytes, replay_lag, slot WAL retained) and on R1.
#      /readyz.
#   c. PATCH A again; poll GET /v1/movies?limit=20&sort=desc every 1 s (stands in for live
#      traffic); after PAUSE_S resume replay; measure R1 catch-up; keep polling until the list
#      shows the new version (max POLL_MAX_S).
#
# Predictions (written before the first run, P3.6 plan):
#   b: by id → new version, list → old version; If-Match with the list's version → 412;
#      /readyz 200 (the health-read ping only checks that R1 answers); slot WAL retained on
#      the primary stays ~0 (physical slot follows the standby's flush, not its replay);
#      lag bytes > 0 and growing with each write.
#   c: R1 catches up < 1 s after resume; the list stays stale until the TTL (60–75 s) of the
#      entry cached from R1 after the last version bump (outbox worker, ~1 s after the PATCH)
#      expires → stale for ~55–75 s AFTER replay resumed, not just while it was paused.
#   Run 1 (2026-12-09): all of the above held (list stale 71 s after R1 caught up in 50 ms).
# Prediction for the re-run after P3.6e (cache misses read the primary): b — the list (miss)
#   shows the NEW version, If-Match with it → 200 (one more write: version +3 in total);
#   c — the list is fresh from the first poll after the PATCH (~0–1 s), during the pause;
#   lag numbers on R1 as in run 1 (R1 is still paused; nobody reads it except the agent tool).
#
# Side effects: 3 PATCH of movie A (2 × 200, 1 × 412 expected): version +2, two
# cache_invalidation_outbox rows; status unchanged. R1 replay paused for ~PAUSE_S + ~3 s.
set -uo pipefail
# P12.5: PATCH needs an admin session — AUTH_EMAIL + exported AUTH_PASSWORD (scripts/lib/auth-session.sh).
source "$(dirname "$0")/lib/auth-session.sh"

BASE_URL="${BASE_URL:-http://127.0.0.1:3000}"
DB="${PGDATABASE:-nebula}"
PRIMARY_PORT="${PRIMARY_PORT:-5432}"
REPLICA_PORT="${REPLICA_PORT:-5433}"
PAUSE_S="${PAUSE_S:-5}"
POLL_MAX_S="${POLL_MAX_S:-100}"
# Replay is resumed inside the poll loop: a pause longer than the loop ends in the exit trap
# instead (P3.6f run: PAUSE_S=240 became ~107 s). Give POLL_MAX_S room to see the catch-up.
if (( PAUSE_S + 10 > POLL_MAX_S )); then
  echo "POLL_MAX_S ($POLL_MAX_S) must exceed PAUSE_S ($PAUSE_S) by at least 10" >&2
  exit 1
fi

if [[ ! -f scripts/p3-replica-lag-drill.sh ]]; then
  echo "run from the repo root" >&2
  exit 1
fi
for bin in psql curl perl; do
  command -v "$bin" >/dev/null || { echo "$bin not found" >&2; exit 1; }
done

qp() { psql -X -q -At -p "$PRIMARY_PORT" -d "$DB" -v ON_ERROR_STOP=1 "$@"; }
qr() { psql -X -q -At -p "$REPLICA_PORT" -d "$DB" -v ON_ERROR_STOP=1 "$@"; }
qrt() { psql -X -q -p "$REPLICA_PORT" -d "$DB" "$@"; }
qpt() { psql -X -q -p "$PRIMARY_PORT" -d "$DB" "$@"; }

ms() { perl -MTime::HiRes=time -e 'printf "%d\n", time*1000'; }
T0="$(ms)"
rel() { echo $(( $(ms) - T0 )); }
log() { echo "[t=$(rel) ms] $*"; }

OUT="$(mktemp -d "${TMPDIR:-/tmp}/p3-6b.XXXXXX")"

# http <name> <method> <path> [if-match] → prints "<code>"; body in $OUT/<name>.body
http() {
  local name="$1" method="$2" path="$3" ifmatch="${4:-}" args=()
  [[ "$method" == PATCH ]] && args+=(-H 'content-type: application/json' -d "{\"status\":\"$STATUS\"}")
  [[ -n "$ifmatch" ]] && args+=(-H "If-Match: \"$ifmatch\"")
  curl -s -o "$OUT/$name.body" -D "$OUT/$name.headers" -w '%{http_code}' --max-time 10 \
    -X "$method" ${args[@]+"${args[@]}"} "${AUTH_HEADERS[@]}" "$BASE_URL$path"
}

# Version of movie A in a list / details body ("-" when A is not in it).
#   The flat JSON object that contains A's id, then its "version" (key order not assumed).
version_in() {
  A="$A" perl -0777 -ne 'my $v = "-"; while (/\{([^{}]*)\}/g) { my $o = $1; if (index($o, "\"id\":\"$ENV{A}\"") >= 0 && $o =~ /"version":(\d+)/) { $v = $1; last } } print $v' "$1"
}

# --- 0. preflight
if ! curl -fsS -o /dev/null "$BASE_URL/readyz"; then
  echo "API not ready at $BASE_URL" >&2
  exit 1
fi
auth_login "$BASE_URL" || exit 1
if [[ "$(qr -c 'SELECT pg_is_in_recovery()')" != "t" ]]; then
  echo "port $REPLICA_PORT is not a standby" >&2
  exit 1
fi
if [[ "$(qr -c 'SELECT pg_get_wal_replay_pause_state()')" != "not paused" ]]; then
  echo "R1 replay is already paused; resume it first: SELECT pg_wal_replay_resume();" >&2
  exit 1
fi

A="$(qp -c "SELECT id FROM movies ORDER BY created_at DESC, id DESC LIMIT 1")" || exit 1
STATUS="$(qp -c "SELECT status FROM movies WHERE id = '$A'")" || exit 1
V0="$(qp -c "SELECT version FROM movies WHERE id = '$A'")" || exit 1

# Unused limits for this run (keys of earlier runs may still be cached within their TTL).
L_PRE=$(( 41 + RANDOM % 20 ))
L_B=$(( 61 + RANDOM % 20 ))

code="$(http pre GET "/v1/movies?limit=$L_PRE&sort=desc")"
if [[ "$code" != 200 || "$(version_in "$OUT/pre.body")" != "$V0" ]]; then
  echo "preflight list: HTTP $code, A version $(version_in "$OUT/pre.body") (expected $V0)" >&2
  exit 1
fi
# Since P3.6e a list read with Redis up goes to the primary, so the lazy read pool may have no
# connection to R1 at all. The readiness ping above opened movies-api:health-read on the read
# target: on R1 it proves PG_REPLICA_* points here and the API runs the P3.5+ code.
READ_SESSIONS="$(qr -c "SELECT count(*) FROM pg_stat_activity WHERE application_name IN ('movies-api:read', 'movies-api:health-read')")"
if [[ "$READ_SESSIONS" == 0 ]]; then
  echo "no movies-api:read / movies-api:health-read session on :$REPLICA_PORT — is the API running with PG_REPLICA_* and the P3.5 code?" >&2
  for port in "$PRIMARY_PORT" "$REPLICA_PORT"; do
    echo "app sessions on :$port: $(psql -X -q -At -p "$port" -d "$DB" -c "
      SELECT coalesce(string_agg(application_name || '=' || n, ', '), 'none')
        FROM (SELECT application_name, count(*) AS n FROM pg_stat_activity
               WHERE application_name LIKE 'movies-%' GROUP BY 1 ORDER BY 1) s")" >&2
  done
  exit 1
fi

echo "db=$DB primary=:$PRIMARY_PORT replica=:$REPLICA_PORT pause=${PAUSE_S}s"
echo "movie A=$A status=$STATUS version=$V0; movies-api read/health-read sessions on R1: $READ_SESSIONS"
echo "out=$OUT"

lag_snapshot() {
  echo "  primary (R1 = slot nebula_replica1):"
  qpt -c "
    SELECT s.slot_name, r.state, r.replay_lsn,
           pg_wal_lsn_diff(pg_current_wal_lsn(), r.replay_lsn) AS replay_behind_bytes,
           pg_wal_lsn_diff(pg_current_wal_lsn(), r.flush_lsn)  AS flush_behind_bytes,
           r.replay_lag,
           pg_size_pretty(pg_wal_lsn_diff(pg_current_wal_lsn(), s.restart_lsn)) AS slot_wal_retained
      FROM pg_stat_replication r JOIN pg_replication_slots s ON s.active_pid = r.pid
     ORDER BY s.slot_name"
  echo "  R1:"
  qrt -c "
    SELECT pg_get_wal_replay_pause_state() AS pause_state,
           pg_wal_lsn_diff(pg_last_wal_receive_lsn(), pg_last_wal_replay_lsn()) AS received_not_replayed_bytes,
           (now() - pg_last_xact_replay_timestamp())::interval(3) AS since_last_replayed_xact,
           (SELECT version FROM movies WHERE id = '$A') AS a_version_on_r1"
}

# --- 1. pause
PAUSED=0
resume() {
  if [[ "$PAUSED" == 1 ]]; then
    qr -c "SELECT pg_wal_replay_resume()" >/dev/null && PAUSED=0 && log "R1 replay resumed (trap)"
  fi
}
trap resume EXIT INT TERM

qr -c "SELECT pg_wal_replay_pause()" >/dev/null || exit 1
PAUSED=1
for _ in 1 2 3 4 5 6 7 8 9 10; do
  [[ "$(qr -c 'SELECT pg_get_wal_replay_pause_state()')" == paused ]] && break
  sleep 0.1
done
log "R1 replay state: $(qr -c 'SELECT pg_get_wal_replay_pause_state()')"

# --- b. stale read without the cache
echo
echo "=== b: read-your-writes across primary and replica"
code="$(http b-patch PATCH "/v1/movies/$A")"
V1="$(version_in "$OUT/b-patch.body")"
log "PATCH A → $code, version $V1"

code="$(http b-get GET "/v1/movies/$A")"
log "GET /v1/movies/A (primary) → $code, version $(version_in "$OUT/b-get.body"), ETag $(grep -i '^etag:' "$OUT/b-get.headers" | tr -d '\r' | cut -d' ' -f2)"

code="$(http b-list GET "/v1/movies?limit=$L_B&sort=desc")"
VL="$(version_in "$OUT/b-list.body")"
log "GET /v1/movies?limit=$L_B (R1, cache miss) → $code, A version $VL"

code="$(http b-ifmatch PATCH "/v1/movies/$A" "$VL")"
log "PATCH A with If-Match: \"$VL\" (version from the list) → $code $(grep -o '"code":"[A-Z_]*"' "$OUT/b-ifmatch.body" | head -1)"

code="$(http b-readyz GET /readyz)"
log "/readyz → $code $(cat "$OUT/b-readyz.body")"

log "lag snapshot:"
lag_snapshot

# --- c. stale entry in the list cache
echo
echo "=== c: list cache filled from the paused replica"
code="$(http c-patch PATCH "/v1/movies/$A")"
V2="$(version_in "$OUT/c-patch.body")"
T_PATCH="$(rel)"
log "PATCH A → $code, version $V2"

poll() {
  local i="$1" c v
  c="$(http "c-poll-$i" GET "/v1/movies?limit=20&sort=desc")"
  v="$(version_in "$OUT/c-poll-$i.body")"
  echo "$c $v"
}

i=0
RESUMED_AT=""
FRESH_AT=""
while (( i < POLL_MAX_S )); do
  i=$((i + 1))
  read -r c v < <(poll "$i")
  log "poll $i: list → $c, A version $v$([[ "$v" == "$V2" ]] && echo ' (fresh)' || echo ' (STALE)')"
  if [[ -z "$RESUMED_AT" && $(( $(rel) - T_PATCH )) -ge $(( PAUSE_S * 1000 )) ]]; then
    log "lag snapshot before resume:"
    lag_snapshot
    qr -c "SELECT pg_wal_replay_resume()" >/dev/null && PAUSED=0
    RESUMED_AT="$(rel)"
    log "R1 replay resumed"
    # Catch-up: how long until R1 shows version V2 of A.
    for ((k = 0; k < 200; k++)); do
      [[ "$(qr -c "SELECT version FROM movies WHERE id = '$A'")" == "$V2" ]] && break
      sleep 0.05
    done
    log "R1 catch-up: A version on R1 = $(qr -c "SELECT version FROM movies WHERE id = '$A'") (want $V2) after $(( $(rel) - RESUMED_AT )) ms"
  fi
  if [[ -n "$RESUMED_AT" && "$v" == "$V2" ]]; then
    FRESH_AT="$(rel)"
    break
  fi
  sleep 1
done

echo
echo "=== summary"
echo "versions: before=$V0 after b PATCH=$V1 list showed=$VL after c PATCH=$V2 primary now=$(qp -c "SELECT version FROM movies WHERE id = '$A'")"
if [[ -n "$FRESH_AT" ]]; then
  echo "list fresh $(( FRESH_AT - RESUMED_AT )) ms after replay resumed ($(( FRESH_AT - T_PATCH )) ms after the PATCH)"
else
  echo "list still stale after $POLL_MAX_S polls"
fi
echo "R1 after the drill:"
lag_snapshot
auth_logout "$BASE_URL"
echo "bodies/headers: $OUT"
