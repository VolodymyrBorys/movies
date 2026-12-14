#!/usr/bin/env bash
# P4.5 drill — what a Redis restart does to the list cache and the rate limiter, with the
# local persistence (RDB `save 3600 1 300 100 60 10000`, AOF off; P4.0). Run by the owner from
# the repo root; API (npm run dev) running; Redis as the Homebrew launchd service
# (sh.brew.redis.plist: KeepAlive true → launchd restarts it, throttled to ~10 s).
#
#   MODE=crash    bash scripts/p4-redis-restart-drill.sh 2>&1 | tee docs/perf/runs/p4-5-crash.txt
#   MODE=graceful bash scripts/p4-redis-restart-drill.sh 2>&1 | tee docs/perf/runs/p4-5-graceful.txt
#
# Steps:
#   1. warm the list page; SAVE (snapshot S holds version key V1 + page P(V1) + no rag_answer
#      bucket). SAVE first also protects any other data in this Redis: a crash loses only the
#      few writes of this drill.
#   2. PATCH movie A (status unchanged → version +1; bumps V1 → V2 at once, → V3 by the outbox
#      ~1 s later); the list shows the new version; spend SPEND rag_answer tokens.
#   3. crash: `kill -9` the Redis process (no save on exit) | graceful: `SHUTDOWN SAVE`.
#      launchd restarts it; the script waits for PING (start it yourself if it does not come
#      back: `brew services start redis`).
#   4. after the restart: which version key is back, how long the list shows A's OLD version
#      (polled every 1 s until it matches the primary), RateLimit-Remaining of one POST.
#
# Predictions (before the first run):
#   crash:    version key = V1 (from S) and P(V1) is restored with its absolute expiry → the
#             list serves A's PRE-WRITE version after a successful PATCH, for the rest of P(V1)'s
#             TTL (~45–70 s after the restart), and nothing will invalidate it (the outbox row
#             is already processed). A POST shows Remaining 9: the SPEND tokens are refunded
#             (the bucket did not exist in S). During the ~10 s gap list reads still answer 200
#             (Redis error → replica read).
#   graceful: SHUTDOWN SAVE writes V3 and the buckets → list fresh at once, Remaining
#             10 − SPEND − 1 (+ refill 1 token / 6 s).
#   Run 1 (2026-12-11): all held; crash → list stale 61.5 s, Remaining 9; Redis back in 0.6 s.
#
# Prediction after the P4.5 fix (new list version on every Redis `ready`, redis.ts), crash:
#   the version key after the restart is V1 for a moment, then a NEW value (neither V1 nor V3;
#   the script reports it as "unknown") → the list is fresh from the first read after the API
#   reconnected; Remaining still 9 (limiter refund is accepted, not fixed).
#
# Side effects: 1 PATCH of movie A (version +1, status unchanged); SPEND + 1 POST
# /v1/rag/answer; one SAVE; Redis is stopped (crash: SIGKILL) and restarted — every client of
# this Redis sees ~10 s of connection errors.
set -uo pipefail
# P12.5: PATCH needs an admin session, POST /v1/rag/answer viewer+ — AUTH_EMAIL + exported
# AUTH_PASSWORD (scripts/lib/auth-session.sh). Sessions live in PostgreSQL: a Redis restart
# does not log the drill out.
source "$(dirname "$0")/lib/auth-session.sh"
export LC_ALL=C

BASE_URL="${BASE_URL:-http://127.0.0.1:3000}"
REDIS_URL="${REDIS_URL:-redis://127.0.0.1:6379}"
MODE="${MODE:-}"
SPEND="${SPEND:-5}"
STALE_MAX_S="${STALE_MAX_S:-120}"

[[ "$MODE" == crash || "$MODE" == graceful ]] || { echo "set MODE=crash or MODE=graceful" >&2; exit 1; }
[[ -f scripts/p4-redis-restart-drill.sh ]] || { echo "run from the repo root" >&2; exit 1; }
for bin in curl perl redis-cli; do command -v "$bin" >/dev/null || { echo "$bin not found" >&2; exit 1; }; done

rc() { redis-cli -u "$REDIS_URL" --no-auth-warning "$@" 2>&1 | tr -d '\r'; }
ms() { perl -MTime::HiRes=time -e 'printf "%d\n", time*1000'; }
sleep_ms() { perl -MTime::HiRes=usleep -e "usleep($1 * 1000)"; }
T0="$(ms)"
log() { echo "[t=$(( $(ms) - T0 )) ms] $*"; }
OUT="$(mktemp -d "${TMPDIR:-/tmp}/p4-5.XXXXXX")"

LIST="$BASE_URL/v1/movies?limit=20&sort=desc"
# Version of movie A in a list/details body ("-" if absent).
version_in() {
  A="$A" perl -0777 -ne 'my $v = "-"; while (/\{([^{}]*)\}/g) { my $o = $1; if (index($o, "\"id\":\"$ENV{A}\"") >= 0 && $o =~ /"version":(\d+)/) { $v = $1; last } } print $v' "$1"
}
list_version() { curl -s --max-time 5 "$LIST" -o "$OUT/l.json" -w '%{http_code}' > "$OUT/l.code"; version_in "$OUT/l.json"; }
db_version() { curl -s --max-time 5 "$BASE_URL/v1/movies/$A" -o "$OUT/d.json"; version_in "$OUT/d.json"; }
post_remaining() {
  curl -s -o /dev/null -D "$OUT/p.h" --max-time 20 -X POST "${AUTH_HEADERS[@]}" -H 'content-type: application/json' \
    -d '{"question":"How does the outbox relay behave during a broker alarm?"}' "$BASE_URL/v1/rag/answer" \
    -w '%{http_code}' > "$OUT/p.code"
  echo "HTTP $(cat "$OUT/p.code") remaining=$(perl -ne 'print $1 if /^RateLimit-Remaining:\s*(\d+)/i' "$OUT/p.h")"
}

# --- preflight
curl -fsS -o /dev/null "$BASE_URL/readyz" || { echo "API not ready at $BASE_URL" >&2; exit 1; }
auth_login "$BASE_URL" || exit 1
[[ "$(rc PING)" == PONG ]] || { echo "Redis PING failed" >&2; exit 1; }
if [[ -n "$(rc --scan --pattern 'rl:{rag_answer}:*' | head -1)" ]]; then
  echo "rag_answer buckets exist (a POST in the last minute): wait ≥ 60 s" >&2; exit 1
fi
curl -fsS "$LIST" -o "$OUT/l.json" || { echo "list GET failed" >&2; exit 1; }
A="$(perl -0777 -ne 'print $1 if /"id":"([0-9a-f-]{36})"/' "$OUT/l.json")"
STATUS="$(perl -0777 -ne 'print $1 if /"status":"([a-z_]+)"/' "$OUT/l.json")"
[[ -n "$A" && -n "$STATUS" ]] || { echo "cannot read movie A" >&2; exit 1; }
echo "mode=$MODE save='$(rc CONFIG GET save | sed -n 2p)' appendonly=$(rc CONFIG GET appendonly | sed -n 2p) movie A=$A"

# --- 1. snapshot S
V_LIST0="$(list_version)"
VK1="$(rc GET movies:list:version)"
PAGE_TTL="$(rc PTTL "movies:v2:list:v$VK1:limit:20:sort:desc:cursor:first")"   # -2 = no such page
log "list shows A v$V_LIST0; version key V1=$VK1; page P(V1) pttl=${PAGE_TTL:-?} ms"
L0="$(rc LASTSAVE)"
log "SAVE → $(rc SAVE) (lastsave $L0 → $(rc LASTSAVE))"

# --- 2. writes after the snapshot
code="$(curl -s -o /dev/null -w '%{http_code}' -X PATCH "${AUTH_HEADERS[@]}" -H 'content-type: application/json' \
  -d "{\"status\":\"$STATUS\"}" "$BASE_URL/v1/movies/$A")"
sleep_ms 2000   # let the outbox worker bump again
V_DB="$(db_version)"; V_LIST1="$(list_version)"
log "PATCH → HTTP $code; primary A v$V_DB; list A v$V_LIST1; version key now $(rc GET movies:list:version)"
for i in $(seq 1 "$SPEND"); do r="$(post_remaining)"; done
log "spent $SPEND rag_answer tokens; last POST: $r"

# --- 3. stop Redis
PID="$(rc INFO server | sed -n 's/^process_id://p')"
STOP_AT="$(ms)"
if [[ "$MODE" == crash ]]; then
  kill -9 "$PID" && log "kill -9 $PID (no save on exit)"
else
  log "SHUTDOWN SAVE → $(rc SHUTDOWN SAVE)"
fi

# --- list reads while Redis is down, until it answers PING again
gap_codes=""; hinted=0
while [[ "$(rc PING)" != PONG ]]; do
  gap_codes+="$(curl -s -o /dev/null -w '%{http_code}' --max-time 5 "$LIST") "
  if (( $(ms) - STOP_AT > 20000 && hinted == 0 )); then
    echo "  Redis not back after 20 s — start it: brew services start redis" >&2; hinted=1
  fi
  (( $(ms) - STOP_AT > 180000 )) && { echo "Redis still down after 180 s, giving up" >&2; exit 1; }
  sleep_ms 500
done
UP_AT="$(ms)"
log "Redis back after $(( UP_AT - STOP_AT )) ms (pid $(rc INFO server | sed -n 's/^process_id://p')); list codes while down: ${gap_codes:-none}"

# --- 4. what came back
# Wait until the API's own client is back (readiness pings Redis): before that a list read
# falls back to the replica and looks "fresh" for the wrong reason.
VK_RESTORED="$(rc GET movies:list:version)"
until curl -s --max-time 2 "$BASE_URL/readyz" | grep -q '"redis":"up"'; do
  (( $(ms) - UP_AT > 15000 )) && { log "API still reports redis down after 15 s"; break; }
  sleep_ms 100
done
sleep_ms 200   # the version bump on `ready` is fire-and-forget
log "API reconnected to Redis $(( $(ms) - UP_AT )) ms after it came back; version key right after the restart: $VK_RESTORED$([[ "$VK_RESTORED" == "$VK1" ]] && echo ' (= V1)')"
VK_AFTER="$(rc GET movies:list:version)"
which="unknown"; [[ "$VK_AFTER" == "$VK1" ]] && which="V1 (snapshot, pre-write)"
log "version key after restart: $VK_AFTER → $which; rag_answer buckets: $(rc --scan --pattern 'rl:{rag_answer}:*' | wc -l | tr -d ' ')"

# Give the API's client time to reconnect (reconnectStrategy ≤ 3.1 s) before judging staleness.
stale_from=""; fresh_at=""
while (( $(ms) - UP_AT < STALE_MAX_S * 1000 )); do
  v="$(list_version)"; c="$(cat "$OUT/l.code")"
  if [[ "$v" == "$V_DB" ]]; then fresh_at="$(ms)"; log "list A v$v (fresh, HTTP $c)"; break; fi
  [[ -z "$stale_from" ]] && { stale_from="$(ms)"; log "list A v$v (STALE, primary v$V_DB, HTTP $c)"; }
  sleep_ms 1000
done
if [[ -n "$fresh_at" && -n "$stale_from" ]]; then
  log "list was stale for $(( fresh_at - stale_from )) ms after the restart (first stale read → first fresh read)"
elif [[ -n "$fresh_at" ]]; then
  log "list fresh from the first read after the restart"
else
  log "list still stale after ${STALE_MAX_S} s"
fi
log "POST after restart: $(post_remaining)  (crash: 9 if the spent tokens were refunded)"
auth_logout "$BASE_URL"
