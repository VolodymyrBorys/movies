#!/usr/bin/env bash
# P3.5 drill — one row lock vs the API's PostgreSQL pool. Run by the owner from the repo root
# with the API running on the host (`npm run dev`, PG_REPLICA_* unset):
#
#   bash scripts/p3-lock-drill.sh 2>&1 | tee docs/perf/runs/p3-5-lock-drill.txt
#
# Timeline (t = seconds after the lock is taken):
#   t=0    psql session `p3-lock-holder` takes FOR UPDATE on movie A and sleeps HOLD_S (20 s);
#   t=1    N (40) parallel PATCH /v1/movies/A;
#   t=1.5  GET /v1/movies/B (another, unlocked movie), GET /v1/movies?limit=5, GET /readyz;
#   t=0..  every 1 s: pg_stat_activity of the app pools, blocking pids, pg_pool_connections;
#   after the holder commits: one PATCH of A + /readyz again (recovery).
#
# Predictions from the code (to compare with the output; written before the first run):
#   - pool write max 10 (PG_POOL_MAX), statement_timeout 2 s, pool wait limit 5 s
#     (connectionTimeoutMillis = PG_CONNECT_TIMEOUT_MS, also bounds the wait for a free client);
#   - PATCH 1–10 hold the 10 connections, UPDATE waits on the row lock (1× wait_event
#     `transactionid`, 9× `tuple`), statement_timeout cancels at ~2 s → SQLSTATE 57014 →
#     not an AppError → HTTP 500 INTERNAL_ERROR; waves 11–20 (~4 s) and 21–30 (~6 s) the same;
#   - PATCH 31–40 never get a connection: pool wait timeout at ~5 s → 500 as well;
#   - GET /v1/movies/B is NOT locked but reads through the write pool (read-after-write
#     path) → queued behind the PATCHes → 500 after ~5 s: one row lock breaks unrelated reads;
#   - GET /v1/movies (list) uses the read pool (cache or primary via a separate Pool) → 200;
#   - /readyz: write ping cannot get a client within 800 ms → 503, postgres_write "down";
#   - pg_pool_connections{pool="write",state="waiting"} up to ~30, total 10;
#   - recovery after the holder commits: PATCH 200, /readyz 200.
# Run 3 prediction (after items 3 + 4: readiness on dedicated connections, application_name
# `<service>:<pool>`): PATCH as in run 2; /readyz → 200 during the drill; samples show
# movies-api:write (lock waits) apart from movies-api:read and movies-api:health-*.
# Run 1 (2026-12-09) matched all of the above. Prediction for the re-run after the P3.5 fix
# (lock_timeout 500 ms + error mapping): PATCH → 503 RESOURCE_LOCKED in waves of 10 every
# ~0.5 s, all done by ~2.5 s; no pool wait timeout; GET /v1/movies/B → 200 after ≤ ~1.5 s
# in the queue; /readyz probably still 503 (pool busy for longer than 800 ms).
#
# Side effects (owner's DB): the recovery PATCH bumps movie A's `version` once and writes one
# cache_invalidation_outbox row (status set to the value it already has); any drill PATCH that
# unexpectedly succeeds does the same. Nothing else is written. Output: stdout + a directory
# under $TMPDIR with every response body (printed at the end).
#
# LAB: simplified — the holder is an *active* session (pg_sleep), not an idle-in-transaction
# one, so idle_in_transaction_session_timeout would not end it; the app-side view is one
# process only.
set -uo pipefail
# P12.5: PATCH needs an admin session — AUTH_EMAIL + exported AUTH_PASSWORD (scripts/lib/auth-session.sh).
# Since P12.4 every PATCH first looks its session up on the WRITE pool (one short query, plus a
# touch UPDATE at most once a minute): during pool exhaustion the lookup itself queues — compare
# runs before/after P12.4 with that in mind.
source "$(dirname "$0")/lib/auth-session.sh"

BASE_URL="${BASE_URL:-http://127.0.0.1:3000}"
DB="${PGDATABASE:-nebula}"
N="${N:-40}"
HOLD_S="${HOLD_S:-20}"
SAMPLES="${SAMPLES:-12}"

if [[ ! -f scripts/p3-lock-drill.sh ]]; then
  echo "run from the repo root" >&2
  exit 1
fi
for bin in psql curl; do
  command -v "$bin" >/dev/null || { echo "$bin not found" >&2; exit 1; }
done
if ! curl -fsS -o /dev/null "$BASE_URL/readyz"; then
  echo "API not ready at $BASE_URL (start it with npm run dev)" >&2
  exit 1
fi
auth_login "$BASE_URL" || exit 1

q() { psql -X -q -d "$DB" -v ON_ERROR_STOP=1 "$@"; }

# Two existing movies: A gets locked, B is the bystander. Oldest rows: stable between runs.
IDS="$(q -At -c "SELECT id FROM movies ORDER BY created_at, id LIMIT 2")" || exit 1
A="$(printf '%s\n' "$IDS" | sed -n 1p)"
B="$(printf '%s\n' "$IDS" | sed -n 2p)"
STATUS="$(q -At -c "SELECT status FROM movies WHERE id = '$A'")" || exit 1
VERSION_BEFORE="$(q -At -c "SELECT version FROM movies WHERE id = '$A'")"
if [[ -z "$A" || -z "$B" || -z "$STATUS" ]]; then
  echo "need two movies in $DB" >&2
  exit 1
fi

OUT="$(mktemp -d "${TMPDIR:-/tmp}/p3-5-lock.XXXXXX")"
PIDS=()
cleanup() { for p in ${PIDS[@]+"${PIDS[@]}"}; do kill "$p" 2>/dev/null; done; }
trap cleanup EXIT INT TERM

ms() { perl -MTime::HiRes=time -e 'printf "%d\n", time*1000'; }
T0=""
rel() { echo $(( $(ms) - T0 )); }

# req <name> <method> <path> [body]: writes "<name> <http_code> <start_ms> <total_s> <error.code>"
req() {
  local name="$1" method="$2" path="$3" body="${4:-}" start code total ecode
  start="$(rel)"
  if [[ -n "$body" ]]; then
    read -r code total < <(curl -s -o "$OUT/$name.body" -w '%{http_code} %{time_total}\n' \
      --max-time 30 -X "$method" -H 'content-type: application/json' -d "$body" "${AUTH_HEADERS[@]}" "$BASE_URL$path")
  else
    read -r code total < <(curl -s -o "$OUT/$name.body" -w '%{http_code} %{time_total}\n' \
      --max-time 30 -X "$method" "${AUTH_HEADERS[@]}" "$BASE_URL$path")
  fi
  ecode="$(grep -o '"code":"[A-Z_]*"' "$OUT/$name.body" 2>/dev/null | head -1 | cut -d'"' -f4)"
  echo "$name $code $start $total ${ecode:--}" >>"$OUT/results.txt"
}

sample() {
  local i
  for ((i = 1; i <= SAMPLES; i++)); do
    echo "--- sample $i t=$(rel) ms"
    q -c "
      SELECT coalesce(nullif(application_name, ''), '?') AS app, state,
             coalesce(wait_event_type || ':' || wait_event, '-') AS wait, count(*) AS n,
             max(now() - query_start)::interval(1) AS longest
        FROM pg_stat_activity
       WHERE datname = current_database() AND pid <> pg_backend_pid()
         AND (application_name LIKE 'movies-api%' OR application_name = 'p3-lock-holder')
       GROUP BY 1, 2, 3 ORDER BY 1, 2, 3" 2>&1
    q -At -c "
      SELECT 'blocked=' || count(DISTINCT a.pid) || ' blockers=' || coalesce(string_agg(DISTINCT b::text, ','), '-')
        FROM pg_stat_activity a, unnest(pg_blocking_pids(a.pid)) b
       WHERE a.datname = current_database()" 2>&1
    curl -s --max-time 2 "$BASE_URL/v1/metrics" | grep '^pg_pool_connections{' | grep 'pool="write"' | tr '\n' ' '
    echo
    sleep 1
  done
}

echo "db=$DB base=$BASE_URL N=$N hold=${HOLD_S}s movie A=$A (status=$STATUS version=$VERSION_BEFORE) B=$B"
echo "out=$OUT"

# 1. Lock holder. PGAPPNAME tags it in pg_stat_activity.
T0="$(ms)"
PGAPPNAME=p3-lock-holder q >"$OUT/holder.txt" 2>&1 <<SQL &
BEGIN;
SELECT id FROM movies WHERE id = '$A' FOR UPDATE;
SELECT pg_sleep($HOLD_S);
COMMIT;
SQL
HOLDER=$!
PIDS+=("$HOLDER")

sample >"$OUT/samples.txt" 2>&1 &
PIDS+=("$!")

# 2. Burst of PATCHes on the locked row.
sleep 1
REQS=()
for ((i = 1; i <= N; i++)); do
  req "patch-$(printf '%02d' "$i")" PATCH "/v1/movies/$A" "{\"status\":\"$STATUS\"}" &
  REQS+=("$!")
done

# 3. Bystanders.
sleep 0.5
req get-other GET "/v1/movies/$B" & REQS+=("$!")
req get-list GET "/v1/movies?limit=5" & REQS+=("$!")
req readyz GET /readyz & REQS+=("$!")

for p in "${REQS[@]}"; do wait "$p"; done
echo "all drill requests done at t=$(rel) ms"

# 4. Recovery after the holder commits.
wait "$HOLDER"
echo "holder finished at t=$(rel) ms: $(tr '\n' ' ' <"$OUT/holder.txt")"
req recovery-patch PATCH "/v1/movies/$A" "{\"status\":\"$STATUS\"}"
req recovery-readyz GET /readyz
wait # sampler

echo
echo "=== samples (app pools in pg_stat_activity, blocking, write pool gauge)"
cat "$OUT/samples.txt"

echo
echo "=== requests: name http_code start_ms total_s error.code"
sort "$OUT/results.txt"

echo
echo "=== PATCH summary: count per http_code/error.code, min-max total_s"
# LC_ALL=C: under uk_UA awk reads "2.14" as 2 and prints a decimal comma (first run: "2,00-6,00").
grep '^patch-' "$OUT/results.txt" | LC_ALL=C awk '
  { k = $2 " " $5; n[k]++; if (!(k in lo) || $4 < lo[k]) lo[k] = $4; if ($4 > hi[k]) hi[k] = $4 }
  END { for (k in n) printf "%s  n=%d  %.2f-%.2f s\n", k, n[k], lo[k], hi[k] }'

echo
echo "readyz body during the drill: $(cat "$OUT/readyz.body" 2>/dev/null)"
echo "movie A version: before=$VERSION_BEFORE after=$(q -At -c "SELECT version FROM movies WHERE id = '$A'")"
auth_logout "$BASE_URL"
echo "bodies: $OUT"
echo "Also copy from the API terminal the error lines of this window (code RESOURCE_LOCKED /"
echo "DEPENDENCY_TIMEOUT / DEPENDENCY_UNAVAILABLE; before the P3.5 fix: raw 57014 and pool timeouts)."
