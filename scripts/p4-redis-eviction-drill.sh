#!/usr/bin/env bash
# P4.4 drill — memory pressure vs the cache and the fail-closed rate limiter, per eviction
# policy. Run by the owner from the repo root with the API (npm run dev) and Redis on the host:
#
#   MODE=volatile-lru bash scripts/p4-redis-eviction-drill.sh 2>&1 | tee docs/perf/runs/p4-4-volatile-lru.txt
#   MODE=noeviction   bash scripts/p4-redis-eviction-drill.sh 2>&1 | tee docs/perf/runs/p4-4-noeviction.txt
#
# What it does (one MODE per run):
#   1. spends 8 of the 10 per-IP tokens of POST /v1/rag/answer (RateLimit-Remaining → 2);
#   2. warms one list page;
#   3. CONFIG SET maxmemory-policy MODE, maxmemory = used_memory + 1 MB (instance-wide!);
#   4. writes filler keys WITH a TTL (10 KB, EX 600) into db 15 until FILL_MB is written
#      (volatile-lru) or Redis answers OOM (noeviction);
#   5. reports which app keys survived (limiter buckets, version key, pages), then one POST and
#      two list GETs, with the cache counters;
#   6. ALWAYS (trap, also on Ctrl+C) restores maxmemory + policy and deletes the filler keys.
#
# Side effects: 9 POST /v1/rag/answer (rate-limit tokens; RAG pipeline with the Gemini stub —
# embed + search; RAG_NOT_CONFIGURED is fine, the limiter runs first); filler keys in db 15
# (the integration-test db) for the duration of the run; maxmemory lowered for ~10–20 s —
# every client of this Redis instance sees the same limit meanwhile.
#
# Predictions (before the first run):
#   volatile-lru: evictions start; the buckets (TTL, idle since step 1) are evicted among the
#     first → the next POST shows RateLimit-Remaining 9 (full bucket) instead of ~1: the
#     limiter was silently reset (fail-OPEN). The version key (no TTL) survives; list pages
#     (TTL) may be evicted → extra misses, no errors.
#   noeviction: filler EVAL fails with OOM; the buckets survive; the POST → 503
#     RATE_LIMIT_UNAVAILABLE (the limiter's script writes → OOM error → fail-closed holds);
#     list GETs → 200, the page SET fails (logged, not counted as a cache error), so EVERY read
#     of an uncached page is a miss served by the PRIMARY (P3.6e) — a silent pass-through.
set -uo pipefail
# P12.5: POST /v1/rag/answer needs a session (viewer+) — AUTH_EMAIL + exported AUTH_PASSWORD
# (scripts/lib/auth-session.sh). The rag_answer client bucket is per user since P12.4
# (rl:{rag_answer}:user:<id>), same capacity as the former per-IP bucket.
source "$(dirname "$0")/lib/auth-session.sh"
export LC_ALL=C

BASE_URL="${BASE_URL:-http://127.0.0.1:3000}"
REDIS_URL="${REDIS_URL:-redis://127.0.0.1:6379}"
MODE="${MODE:-volatile-lru}"
FILL_MB="${FILL_MB:-3}"
SPEND="${SPEND:-8}"
if [[ "$REDIS_URL" =~ ^(redis://[^/]*)(/[0-9]+)?$ ]]; then
  FILL_URL="${BASH_REMATCH[1]}/15"
else
  echo "cannot derive the db-15 URL from REDIS_URL (expected redis://host:port[/db])" >&2; exit 1
fi
FILL_PREFIX="p4:filler:"

case "$MODE" in volatile-lru|noeviction|allkeys-lru) ;; *) echo "MODE: volatile-lru|noeviction|allkeys-lru" >&2; exit 1 ;; esac
[[ -f scripts/p4-redis-eviction-drill.sh ]] || { echo "run from the repo root" >&2; exit 1; }
for bin in curl perl redis-cli; do command -v "$bin" >/dev/null || { echo "$bin not found" >&2; exit 1; }; done

rc()  { redis-cli -u "$REDIS_URL" --no-auth-warning "$@" | tr -d '\r'; }
rcf() { redis-cli -u "$FILL_URL"  --no-auth-warning "$@" | tr -d '\r'; }
info_field() { rc INFO "$1" | sed -n "s/^$2://p"; }
ms() { perl -MTime::HiRes=time -e 'printf "%d\n", time*1000'; }
T0="$(ms)"
log() { echo "[t=$(( $(ms) - T0 )) ms] $*"; }

OLD_MAX="$(rc CONFIG GET maxmemory | sed -n 2p)"
OLD_POLICY="$(rc CONFIG GET maxmemory-policy | sed -n 2p)"
[[ -n "$OLD_MAX" && -n "$OLD_POLICY" ]] || { echo "CONFIG GET failed" >&2; exit 1; }
# The trap restores what it found at the start: if a killed run (kill -9, closed terminal)
# left a low limit behind, "restoring" would keep it. The local baseline is maxmemory 0 (P4.0).
if [[ "$OLD_MAX" != 0 && "${ALLOW_NONZERO_MAXMEMORY:-0}" != 1 ]]; then
  echo "maxmemory is $OLD_MAX (policy $OLD_POLICY), expected 0 — a previous run may not have restored it." >&2
  echo "Restore: redis-cli CONFIG SET maxmemory 0 && redis-cli CONFIG SET maxmemory-policy noeviction" >&2
  echo "(or ALLOW_NONZERO_MAXMEMORY=1 if this limit is intended)" >&2
  exit 1
fi

restore() {
  rc CONFIG SET maxmemory "$OLD_MAX" >/dev/null
  rc CONFIG SET maxmemory-policy "$OLD_POLICY" >/dev/null
  local n=0 k
  while IFS= read -r k; do [[ -n "$k" ]] && rcf UNLINK "$k" >/dev/null && n=$((n + 1)); done \
    < <(rcf --scan --pattern "${FILL_PREFIX}*")
  echo "[restore] maxmemory=$(rc CONFIG GET maxmemory | sed -n 2p) policy=$(rc CONFIG GET maxmemory-policy | sed -n 2p), filler keys deleted: $n"
}
trap restore EXIT

OUT="$(mktemp -d "${TMPDIR:-/tmp}/p4-4.XXXXXX")"

post() {  # → "HTTP <code> remaining=<RateLimit-Remaining> code=<error code>"
  curl -s -o "$OUT/post.body" -D "$OUT/post.h" --max-time 20 -X POST "${AUTH_HEADERS[@]}" \
    -H 'content-type: application/json' \
    -d '{"question":"How does the outbox relay behave during a broker alarm?"}' \
    "$BASE_URL/v1/rag/answer" -w '%{http_code}' > "$OUT/post.code"
  printf 'HTTP %s remaining=%s code=%s\n' "$(cat "$OUT/post.code")" \
    "$(perl -ne 'print $1 if /^RateLimit-Remaining:\s*(\d+)/i' "$OUT/post.h")" \
    "$(perl -0777 -ne 'print $1 if /"code":"([A-Z_]+)"/' "$OUT/post.body")"
}
metric() {
  curl -s "$BASE_URL/v1/metrics" | perl -ne '$s += $1 if /^cache_requests_total\{[^}]*cache="movies_list"[^}]*result="'"$1"'"[^}]*\}\s+(\S+)/; END { print $s + 0 }'
}
app_keys() {
  printf 'buckets=%s version=%s pages=%s' \
    "$(rc --scan --pattern 'rl:{rag_answer}:*' | wc -l | tr -d ' ')" \
    "$(rc EXISTS movies:list:version)" \
    "$(rc --scan --pattern 'movies:v2:list:*' | wc -l | tr -d ' ')"
}

# --- preflight
curl -fsS -o /dev/null "$BASE_URL/readyz" || { echo "API not ready at $BASE_URL" >&2; exit 1; }
auth_login "$BASE_URL" || exit 1
[[ "$(rc PING)" == PONG ]] || { echo "Redis PING failed" >&2; exit 1; }
if [[ -n "$(rc --scan --pattern 'rl:{rag_answer}:*' | head -1)" ]]; then
  echo "rag_answer buckets exist (a POST in the last minute): wait ≥ 60 s for a full bucket" >&2
  exit 1
fi
echo "mode=$MODE fill=${FILL_MB}MB old maxmemory=$OLD_MAX policy=$OLD_POLICY fill db: ${FILL_URL##*/}"

# --- 1. spend tokens
for i in $(seq 1 "$SPEND"); do r="$(post)"; done
log "spent $SPEND tokens; last POST: $r"
for k in $(rc --scan --pattern 'rl:{rag_answer}:*'); do
  echo "  bucket $k: ttl $(rc PTTL "$k") ms, $(rc MEMORY USAGE "$k") B"
done

# --- 2. warm a list page
LIST="$BASE_URL/v1/movies?limit=20&sort=desc"
curl -fsS -o /dev/null "$LIST" || { echo "list GET failed" >&2; exit 1; }
log "app keys before: $(app_keys)"

# --- 3. memory limit
USED="$(info_field memory used_memory)"
LIMIT=$(( USED + 1024 * 1024 ))
rc CONFIG SET maxmemory-policy "$MODE" >/dev/null
rc CONFIG SET maxmemory "$LIMIT" >/dev/null
EV0="$(info_field stats evicted_keys)"
log "used_memory=$USED → maxmemory=$LIMIT policy=$MODE"

# --- 4. fill (TTL'd keys, db 15) in batches of 50 × 10 KB
FILL_LUA='local v = string.rep("x", tonumber(ARGV[2]))
for i = 0, tonumber(ARGV[1]) - 1 do redis.call("SET", ARGV[3] .. (tonumber(ARGV[4]) + i), v, "EX", 600) end
return tonumber(ARGV[1])'
written=0; batch=0; target=$(( FILL_MB * 1024 * 1024 ))
while (( written < target )); do
  r="$(rcf EVAL "$FILL_LUA" 0 50 10240 "$FILL_PREFIX" $(( batch * 50 )) 2>&1)"
  if [[ "$r" != 50 ]]; then log "fill stopped after $written B: $r"; break; fi
  written=$(( written + 50 * 10240 )); batch=$(( batch + 1 ))
done
log "filled $written B; used_memory=$(info_field memory used_memory) evicted_keys +$(( $(info_field stats evicted_keys) - EV0 ))"

# --- 5. what survived, and how the app behaves
log "app keys after: $(app_keys)"
H0="$(metric hit)"; M0="$(metric miss)"; E0="$(metric error)"
log "POST /v1/rag/answer: $(post)  (≈1 expected if the bucket survived, 9 if it was evicted)"
for i in 1 2; do
  t="$(ms)"; c="$(curl -s -o /dev/null -w '%{http_code}' --max-time 10 "$LIST")"
  log "GET list #$i: HTTP $c in $(( $(ms) - t )) ms"
done
log "cache counters delta: hit +$(( $(metric hit) - H0 )) miss +$(( $(metric miss) - M0 )) error +$(( $(metric error) - E0 ))"
log "app keys at the end: $(app_keys); evicted_keys total +$(( $(info_field stats evicted_keys) - EV0 ))"
auth_logout "$BASE_URL"
