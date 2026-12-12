#!/usr/bin/env bash
# P4.3 drill — a SLOW (unresponsive but connected) Redis vs the API. Run by the owner from the
# repo root with the API (npm run dev) and Redis on the host:
#
#   bash scripts/p4-redis-pause-drill.sh 2>&1 | tee docs/perf/runs/p4-3-pause-all.txt
#   MODE=WRITE bash scripts/p4-redis-pause-drill.sh 2>&1 | tee docs/perf/runs/p4-3-pause-write.txt
#
# `CLIENT PAUSE <ms> ALL` stops Redis from answering any client (commands are queued on the
# server and run when the pause ends); `WRITE` pauses only write commands (SET, EVAL/EVALSHA of
# a writing script). The connection stays up: this is the gray failure, unlike Redis down
# (socket closed → instant error → PostgreSQL fallback).
#
# Mechanism under test (node_modules/@redis/client 6.4.0, commands-queue.d.ts): `timeout` in
# commandOptions applies only while a command WAITS TO BE SENT; once written it has no timer
# unless `rejectInFlight: true` (experimental). With disableOfflineQueue and a healthy socket
# every command is written at once, so `commandOptions.timeout: 1000` in redis.ts never fires.
#
# Predictions (before the first run), PAUSE_MS=3000:
#   ALL:
#   - list GETs started during the pause: 200 after ≈ the remaining pause (up to 3 s), NOT after
#     1 s and NOT served from PostgreSQL; `cache_requests_total{result="error"}` unchanged.
#   - GET /v1/movies/:id (no Redis): fast — control.
#   - PATCH: row committed at once, response held until the pause ends (immediate invalidation
#     SET waits) → ≈ 3 s.
#   - POST /v1/rag/answer: the limiter's EVALSHA waits → the request proceeds after ≈ 3 s; the
#     fail-closed 503 RATE_LIMIT_UNAVAILABLE never fires (it needs an error, not a stall).
#   - /readyz: answers at its own check timeout with redis down, HTTP 200 (Redis never fails
#     readiness).
#   WRITE: list hits unaffected (GET is a read); PATCH and rag/answer held ≈ 3 s as above.
#   Run 1 (2026-12-11, before the fix): all of the above held (docs/progress/redis.md → P4.3).
#
# Prediction after the fix (rejectInFlight + 100 ms timeout in redis.ts), ALL:
#   - list GETs during the pause: 200 from PostgreSQL after ~100 ms (version GET times out →
#     cache skipped; replica read since Redis "failed"), cache `error` +1 per request; many
#     more list requests complete during the pause than in run 1.
#   - PATCH ~100 ms (invalidation SET times out, logged, outbox retries — it too times out
#     while the pause lasts, then succeeds).
#   - rag/answer: 503 RATE_LIMIT_UNAVAILABLE after ~100 ms (fail-closed restored).
#   - by-id and /readyz unchanged.
#   WRITE: hits unaffected; a miss returns after ~100 ms (page SET times out, logged, page
#   served); PATCH ~100 ms; rag/answer 503 after ~100 ms.
#
# Side effects: 1 PATCH of movie A (status unchanged → version +1); 1 POST /v1/rag/answer
# (uses one rate-limit token; Gemini stub by default, so embed + search only; 503
# RAG_NOT_CONFIGURED without RAG config is fine — the limiter runs before that check).
# Redis is unpaused on exit (trap), even on Ctrl+C.
set -uo pipefail
# P12.5: PATCH needs an admin session, POST /v1/rag/answer viewer+ — AUTH_EMAIL + exported
# AUTH_PASSWORD (scripts/lib/auth-session.sh). Login happens BEFORE the pause (it needs the
# limiter, i.e. Redis); the session lookup during the pause is a PostgreSQL query, unaffected.
source "$(dirname "$0")/lib/auth-session.sh"
export LC_ALL=C   # printf %f: the owner's locale uses a decimal comma (2026-12-11 run)

BASE_URL="${BASE_URL:-http://127.0.0.1:3000}"
REDIS_URL="${REDIS_URL:-redis://127.0.0.1:6379}"
MODE="${MODE:-ALL}"
PAUSE_MS="${PAUSE_MS:-3000}"
READERS="${READERS:-4}"
LEAD_MS=1000   # readers run this long before the pause
TAIL_MS=2000   # and this long after it

[[ "$MODE" == ALL || "$MODE" == WRITE ]] || { echo "MODE must be ALL or WRITE" >&2; exit 1; }
[[ -f scripts/p4-redis-pause-drill.sh ]] || { echo "run from the repo root" >&2; exit 1; }
for bin in curl perl redis-cli; do
  command -v "$bin" >/dev/null || { echo "$bin not found" >&2; exit 1; }
done

rc() { redis-cli -u "$REDIS_URL" --no-auth-warning "$@" | tr -d '\r'; }
ms() { perl -MTime::HiRes=time -e 'printf "%d\n", time*1000'; }
OUT="$(mktemp -d "${TMPDIR:-/tmp}/p4-3.XXXXXX")"
trap 'rc CLIENT UNPAUSE >/dev/null 2>&1; kill $(jobs -p) 2>/dev/null' EXIT

# timed <label> <curl args...> → "<label> <start_ms> <code> <seconds>" appended to $OUT/timed
timed() {
  local label="$1"; shift
  local t; t="$(ms)"
  local r; r="$(curl -s -o /dev/null -w '%{http_code} %{time_total}' --max-time 20 "$@")"
  echo "$label $t $r" >> "$OUT/timed"
}

metric() {  # sum of cache_requests_total{cache="movies_list",result=<r>} on the API
  curl -s "$BASE_URL/v1/metrics" | perl -ne '$s += $1 if /^cache_requests_total\{[^}]*cache="movies_list"[^}]*result="'"$1"'"[^}]*\}\s+(\S+)/; END { print $s + 0 }'
}

# --- preflight
curl -fsS -o /dev/null "$BASE_URL/readyz" || { echo "API not ready at $BASE_URL" >&2; exit 1; }
auth_login "$BASE_URL" || exit 1
[[ "$(rc PING)" == PONG ]] || { echo "Redis PING failed at $REDIS_URL" >&2; exit 1; }
LIST="$BASE_URL/v1/movies?limit=20&sort=desc"
curl -fsS "$LIST" -o "$OUT/list.json" || { echo "list GET failed" >&2; exit 1; }
A="$(perl -0777 -ne 'print $1 if /"id":"([0-9a-f-]{36})"/' "$OUT/list.json")"
STATUS="$(perl -0777 -ne 'print $1 if /"status":"([a-z_]+)"/' "$OUT/list.json")"
[[ -n "$A" && -n "$STATUS" ]] || { echo "cannot read movie A from the list" >&2; exit 1; }
ERR0="$(metric error)"; MISS0="$(metric miss)"; HIT0="$(metric hit)"

echo "mode=$MODE pause=${PAUSE_MS}ms readers=$READERS movie A=$A status=$STATUS"
echo "cache counters before: hit=$HIT0 miss=$MISS0 error=$ERR0"

# --- readers: sequential GET loops from T0 to pause end + TAIL
T0="$(ms)"
END=$(( T0 + LEAD_MS + PAUSE_MS + TAIL_MS ))
for r in $(seq 1 "$READERS"); do
  ( while (( $(ms) < END )); do timed "list" "$LIST"; done ) &
done

# --- pause
perl -MTime::HiRes=usleep -e "usleep($LEAD_MS * 1000)"
P0="$(ms)"
echo "[t=$(( P0 - T0 )) ms] CLIENT PAUSE $PAUSE_MS $MODE → $(rc CLIENT PAUSE "$PAUSE_MS" "$MODE")"
P1=$(( P0 + PAUSE_MS ))

# --- probes, 200 ms into the pause, in parallel
perl -MTime::HiRes=usleep -e 'usleep(200_000)'
timed "by-id" "$BASE_URL/v1/movies/$A" &
timed "patch" -X PATCH "${AUTH_HEADERS[@]}" -H 'content-type: application/json' -d "{\"status\":\"$STATUS\"}" "$BASE_URL/v1/movies/$A" &
timed "rag-answer" -X POST "${AUTH_HEADERS[@]}" -H 'content-type: application/json' \
  -d '{"question":"How does the outbox relay behave during a broker alarm?"}' "$BASE_URL/v1/rag/answer" &
timed "readyz" "$BASE_URL/readyz" &
curl -s --max-time 20 "$BASE_URL/readyz" -o "$OUT/readyz.json" &

wait
ERR1="$(metric error)"; MISS1="$(metric miss)"; HIT1="$(metric hit)"

echo
echo "=== probes (started ~200 ms into the pause; pause ends at t=$(( P1 - T0 )) ms)"
grep -v '^list ' "$OUT/timed" | sort -k2n | while read -r label t code secs; do
  printf '  %-11s start t=%5d ms  HTTP %s  %6.0f ms  (ends %+d ms vs pause end)\n' \
    "$label" $(( t - T0 )) "$code" "$(perl -e "print $secs*1000")" \
    "$(perl -e "printf '%d', $t + $secs*1000 - $P1")"
done
echo "  readyz body: $(cat "$OUT/readyz.json")"

echo
echo "=== list GETs by start time (before / during / after the pause)"
grep '^list ' "$OUT/timed" | P0="$P0" P1="$P1" perl -ne '
  my (undef, $t, $code, $s) = split; my $ms = $s * 1000;
  my $w = $t < $ENV{P0} ? "before" : $t < $ENV{P1} ? "during" : "after";
  push @{$l{$w}}, $ms; $c{$w}{$code}++;
  END { for my $w (qw(before during after)) { my @v = sort { $a <=> $b } @{$l{$w} // []};
          next unless @v;
          printf "  %-6s n=%-4d med %7.1f ms  max %7.1f ms  codes %s\n", $w, scalar @v, $v[$#v/2], $v[-1],
            join(",", map { "$_×$c{$w}{$_}" } sort keys %{$c{$w}}) } }'
echo
echo "cache counters delta: hit +$(( ${HIT1%.*} - ${HIT0%.*} )) miss +$(( ${MISS1%.*} - ${MISS0%.*} )) error +$(( ${ERR1%.*} - ${ERR0%.*} ))"
auth_logout "$BASE_URL"
echo "raw timings: $OUT/timed"
