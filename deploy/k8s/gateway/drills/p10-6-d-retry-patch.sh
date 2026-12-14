#!/usr/bin/env bash
# P10.6 d — why the edge must never retry writes: one client PATCH, a row lock held in
# PostgreSQL, a LAB-ONLY retry policy on the `default` rule (where PATCH lands). Run by the
# owner from the repo root (owner-approved 2026-12-08: writes to ONE row of the local DB):
#
#   bash deploy/k8s/gateway/drills/p10-6-d-retry-patch.sh
#   PSQL='psql -h ... nebula' bash deploy/k8s/gateway/drills/p10-6-d-retry-patch.sh   # other connection
#
# Mechanism (src/modules/movies/movies.repository.ts updateMovie): PATCH = one transaction,
# `UPDATE movies SET status, version = version + 1 WHERE id AND (If-Match versions)` + an
# INSERT into cache_invalidation_outbox. The app does not cancel it when the client (Envoy)
# goes away. While psql holds `FOR UPDATE` on the row, every attempt waits for the lock; Envoy's
# per-try timeout gives up on each attempt and starts the next one, but the waiting UPDATEs
# stay queued in PostgreSQL and all run when the lock is released.
#
# Timing (chosen so all edge attempts end BEFORE the lock is released, and every queued UPDATE
# starts BEFORE its own 2 s statement_timeout): lock held 1.5 s; PATCH sent ~0.3 s after the
# lock; per-try 0.2 s, backoff 25–50 ms, 2 retries → 3 attempts over ≈ 0.7 s → client gets the
# edge's answer (expected 504, upstream per-try timeout) at ≈ 0.7 s; lock released at ≈ 1.5 s;
# the oldest UPDATE would time out at ≈ 2.3 s (after release).
#
# Runs:
#   0 control — no policy: PATCH waits for the lock, then 200, version +1, 1 outbox row.
#   1 policy, no If-Match: expected client 504, version +3, 3 outbox rows (one client request).
#   2 policy, If-Match = current ETag: expected client 504, version +1, 1 outbox row; the two
#     retried attempts get 412 inside the system — a client that retries ITSELF with the same
#     ETag now gets 412 for a write that DID happen.
# The lab policy is deleted on exit (trap). The row's version bumps are not rolled back (LAB).
set -uo pipefail
# P12.5: PATCH needs an admin session — AUTH_EMAIL + exported AUTH_PASSWORD (scripts/lib/auth-session.sh);
# the kind api pods use the host DB, so the CLI-created user works here too.
source "$(dirname "$0")/../../../../scripts/lib/auth-session.sh"

CTX="${CTX:-kind-movies}"
BASE_URL="${BASE_URL:-https://127.0.0.1:8443}"
ADMIN_LOCAL_PORT="${ADMIN_LOCAL_PORT:-19100}"
PSQL="${PSQL:-psql nebula}"
LOCK_S="${LOCK_S:-1.5}"
POLICY=movies-api-default-retry-lab
ROUTE_CLUSTER="cluster.httproute/movies/movies-api/rule/0" # rule `default`

k() { kubectl --context "$CTX" "$@"; }
# $PSQL is split on purpose (command + args).
# shellcheck disable=SC2086
q() { $PSQL -X -q -t -A -v ON_ERROR_STOP=1 "$@"; }

kubectl config get-contexts "$CTX" >/dev/null 2>&1 || { echo "kube context $CTX not found" >&2; exit 1; }
q -c 'SELECT 1' >/dev/null || { echo "psql failed: set PSQL='psql <args> <db>'" >&2; exit 1; }

OUT="$(mktemp -d "${TMPDIR:-/tmp}/p10-6-d.XXXXXX")"
PIDS=()
cleanup() {
  k -n movies delete backendtrafficpolicy "$POLICY" --ignore-not-found >/dev/null 2>&1 \
    && echo "(lab policy $POLICY removed)"
  for p in ${PIDS[@]+"${PIDS[@]}"}; do kill "$p" 2>/dev/null; done
}
trap cleanup EXIT

ENVOY_POD="$(k -n envoy-gateway-system get pod \
  -l gateway.envoyproxy.io/owning-gateway-name=movies,gateway.envoyproxy.io/owning-gateway-namespace=gateway \
  -o jsonpath='{.items[0].metadata.name}')"
k -n envoy-gateway-system port-forward "pod/$ENVOY_POD" "$ADMIN_LOCAL_PORT:19000" >"$OUT/port-forward.log" 2>&1 &
PIDS+=($!)
ADMIN="http://127.0.0.1:$ADMIN_LOCAL_PORT"
for _ in $(seq 1 40); do curl -s -o /dev/null "$ADMIN/ready" && break; sleep 0.25; done
stat() {
  local re v
  re="^$(printf '%s' "$1" | sed 's/\./\\./g')\$"
  v="$(curl -s --get --data-urlencode "filter=$re" "$ADMIN/stats" | awk -F': ' 'NR==1{print $2}')"
  echo "${v:-0}"
}

auth_login "$BASE_URL" -k || exit 1
ID="$(curl -sk "$BASE_URL/v1/movies?limit=1" | grep -o '"id":"[^"]*"' | head -n 1 | cut -d'"' -f4)"
[[ -n "$ID" ]] || { echo "no movie id from the list" >&2; exit 1; }
echo "movie: $ID"

# Via stdin, not -c: psql does not interpolate -v variables in a -c string.
row() { q -v id="$ID" <<<"SELECT version FROM movies WHERE id = :'id';"; }
outbox() { q -v id="$ID" <<<"SELECT count(*) FROM cache_invalidation_outbox WHERE aggregate_id = :'id';"; }

one_run() {
  local name="$1" if_match="$2" v0 o0 r0 t0 p0 res v1 o1
  sleep 1
  v0="$(row)"; o0="$(outbox)"
  r0="$(stat "$ROUTE_CLUSTER.upstream_rq_retry")"; t0="$(stat "$ROUTE_CLUSTER.upstream_rq_per_try_timeout")"
  p0="$(stat "$ROUTE_CLUSTER.upstream_rq_total")"
  # Hold the row lock for LOCK_S seconds in a separate session.
  q -v id="$ID" -v s="$LOCK_S" >"$OUT/lock-$name.log" 2>&1 <<'SQL' &
BEGIN;
SELECT id FROM movies WHERE id = :'id' FOR UPDATE;
SELECT pg_sleep(:s);
COMMIT;
SQL
  local lock_pid=$!
  sleep 0.3
  local hdr=()
  [[ -n "$if_match" ]] && hdr=(-H "If-Match: $if_match")
  res="$(curl -sk -o "$OUT/patch-$name.json" -w '%{http_code} %{time_total}s' -X PATCH \
    "${AUTH_HEADERS[@]}" -H 'content-type: application/json' ${hdr[@]+"${hdr[@]}"} \
    --data '{"status":"published"}' "$BASE_URL/v1/movies/$ID")"
  wait "$lock_pid"
  sleep 2.5 # let the queued UPDATEs finish (statement_timeout 2 s)
  v1="$(row)"; o1="$(outbox)"
  printf '%-34s client=%-14s version %s→%s (+%s)  outbox +%s  edge: attempts=%s retries=%s per_try_timeouts=%s\n' \
    "$name" "$res" "$v0" "$v1" $(( v1 - v0 )) $(( o1 - o0 )) \
    $(( $(stat "$ROUTE_CLUSTER.upstream_rq_total") - p0 )) \
    $(( $(stat "$ROUTE_CLUSTER.upstream_rq_retry") - r0 )) \
    $(( $(stat "$ROUTE_CLUSTER.upstream_rq_per_try_timeout") - t0 ))
  echo "    body: $(head -c 160 "$OUT/patch-$name.json")"
}

echo
echo "==> run 0: control, no edge retries"
k -n movies delete backendtrafficpolicy "$POLICY" --ignore-not-found >/dev/null
one_run "0 control (no policy)" ""

echo
echo "==> lab policy: retries on rule default (PATCH lands there)"
k apply -f - <<'EOF'
# LAB ONLY — never keep: retries on the rule that carries writes.
apiVersion: gateway.envoyproxy.io/v1alpha1
kind: BackendTrafficPolicy
metadata:
  name: movies-api-default-retry-lab
  namespace: movies
spec:
  targetRefs:
    - group: gateway.networking.k8s.io
      kind: HTTPRoute
      name: movies-api
      sectionName: default
  retry:
    numRetries: 2
    retryOn:
      triggers: [connect-failure, reset, retriable-status-codes]
      httpStatusCodes: [500, 502, 503]
    perRetry:
      timeout: 200ms
      backOff:
        baseInterval: 25ms
        maxInterval: 50ms
EOF
sleep 3
k -n movies get backendtrafficpolicy "$POLICY" \
  -o jsonpath='{range .status.ancestors[*]}{range .conditions[*]}  {.type}={.status}/{.reason}{"\n"}{end}{end}'

echo
echo "==> run 1: policy, no If-Match"
one_run "1 retries, no If-Match" ""

echo
echo "==> run 2: policy, If-Match = current ETag"
ETAG="$(curl -sk -D - -o /dev/null "$BASE_URL/v1/movies/$ID" | awk -F': ' 'tolower($1)=="etag"{print $2}' | tr -d '\r')"
echo "ETag: $ETAG"
one_run "2 retries, If-Match $ETAG" "$ETAG"

echo
echo "--- app log: PATCH lines of the last 2 min (pod, status, responseTime, msg)"
k -n movies logs -l app.kubernetes.io/component=api --since=2m --prefix 2>/dev/null \
  | grep "\"method\":\"PATCH\"" \
  | while IFS= read -r line; do
      grep -oE '(^\[[^]]*\])|"(statusCode|responseTime|msg)":[^,}]*' <<<"$line" | paste -sd' ' -
    done

auth_logout "$BASE_URL" -k
echo
echo "All output: $OUT"
