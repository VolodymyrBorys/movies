#!/usr/bin/env bash
# P10.6 c (+ the deferred P10.5 d) — a bad canary at 10 % under k6, first WITHOUT edge retries,
# then WITH the `reads` retry policy, then rollback to weight 0. Run by the owner from the repo
# root, one terminal, ~6.5 min:
#
#   bash deploy/k8s/gateway/drills/p10-6-c-retry-get.sh
#
# Timeline (k6 rollout.ts, 100 req/s × 5 min, all GET /v1/movies* → rule `reads`):
#   0:00  k6 starts, canary weight 0, no retry policy
#   0:30  canary weight 10 on default/reads/slow            → phase A (no retries)
#   2:00  apply backend-traffic-policy.yaml (retries)      → phase B (retries)
#   3:30  canary weight 0 (rollback); time of the last request to the canary is measured
#   5:00  k6 ends; canary restored (env removed); the retry policy stays (resting state)
#
# Bad canary: `kubectl set env` PG_STATEMENT_TIMEOUT_MS=1 on the canary only (no file change;
# removed at the end). If the bad canary never becomes Ready (/readyz fails at 1 ms) the script
# stops — that is a finding, not a script error.
#
# Numbers come from Envoy admin stats snapshots at the phase boundaries (no Prometheus timing
# issues): client-visible 5xx (downstream of the https listener), upstream 5xx + retries of the
# `reads` cluster. The Envoy access log is streamed to a file for the rollback time.
#
# Safety: on any exit after the weights were changed, the trap sets all canary weights back to 0
# and removes the canary env. Changes nothing in the database.
set -uo pipefail
# 2026-12-14: the smoke step uses `x-canary`, which needs `x-canary-key` (export CANARY_KEY).
source "$(dirname "$0")/../../../../scripts/lib/canary-key.sh"
canary_key_init || exit 1 # fail before any change if CANARY_KEY is unset

CTX="${CTX:-kind-movies}"
BASE_URL="${BASE_URL:-https://127.0.0.1:8443}"
ADMIN_LOCAL_PORT="${ADMIN_LOCAL_PORT:-19100}"
CANARY_WEIGHT="${CANARY_WEIGHT:-10}"
ROUTE_CLUSTER="cluster.httproute/movies/movies-api/rule/2" # rule `reads`
LISTENER_PREFIX="http.https-10443"

k() { kubectl --context "$CTX" "$@"; }
now() { node -e 'process.stdout.write(new Date().toISOString())'; }

kubectl config get-contexts "$CTX" >/dev/null 2>&1 || { echo "kube context $CTX not found" >&2; exit 1; }
[[ -f deploy/k8s/gateway/backend-traffic-policy.yaml ]] || { echo "run from the repo root" >&2; exit 1; }

OUT="$(mktemp -d "${TMPDIR:-/tmp}/p10-6-c.XXXXXX")"
PIDS=()
CHANGED=0

set_weight() {
  local w="$1" ops="" i
  for i in 0 2 3 4; do  # weighted rules: default, reads, slow, events (2026-12-13)
    ops="$ops{\"op\":\"replace\",\"path\":\"/spec/rules/$i/backendRefs/1/weight\",\"value\":$w},"
  done
  k -n movies patch httproute movies-api --type=json -p "[${ops%,}]"
}

restore() {
  if [[ "$CHANGED" == 1 ]]; then
    echo
    echo "==> restore: canary weights 0, canary env removed"
    set_weight 0 || echo "!! weight restore FAILED — run: kubectl --context $CTX apply -k deploy/k8s/gateway" >&2
    k -n movies set env deploy/movies-api-canary PG_STATEMENT_TIMEOUT_MS- >/dev/null \
      || echo "!! canary env restore FAILED — run: kubectl --context $CTX apply -k deploy/k8s/canary" >&2
    k -n movies rollout status deploy/movies-api-canary --timeout=90s
    CHANGED=0
  fi
  for p in ${PIDS[@]+"${PIDS[@]}"}; do kill "$p" 2>/dev/null; done
  canary_key_cleanup
}
trap restore EXIT

# --- preconditions -------------------------------------------------------------------------
# The script relies on rule indices 0–4 (set_weight patches 0/2/3/4, ROUTE_CLUSTER = rule/2):
# check those as a prefix, so rules appended later (rule/5 metrics-deny, 2026-12-13) don't
# break the check. Was an exact 4-name match, stale since `events` was appended.
NAMES="$(k -n movies get httproute movies-api -o jsonpath='{.spec.rules[*].name}')"
EXPECTED_PREFIX="default canary-header reads slow events"
if [[ "$NAMES" != "$EXPECTED_PREFIX" && "$NAMES" != "$EXPECTED_PREFIX "* ]]; then
  echo "unexpected rule order: '$NAMES' (expected to start with: $EXPECTED_PREFIX)" >&2
  exit 1
fi
k -n movies rollout status deploy/movies-api-canary --timeout=10s >/dev/null \
  || { echo "canary not Ready — apply deploy/k8s/canary first" >&2; exit 1; }
echo "==> 0/6 server dry-run of the retry policy"
k apply --dry-run=server -f deploy/k8s/gateway/backend-traffic-policy.yaml || exit 1
k -n movies delete backendtrafficpolicy movies-api-reads --ignore-not-found

ENVOY_POD="$(k -n envoy-gateway-system get pod \
  -l gateway.envoyproxy.io/owning-gateway-name=movies,gateway.envoyproxy.io/owning-gateway-namespace=gateway \
  -o jsonpath='{.items[0].metadata.name}')"
[[ -n "$ENVOY_POD" ]] || { echo "Envoy pod not found" >&2; exit 1; }
k -n envoy-gateway-system port-forward "pod/$ENVOY_POD" "$ADMIN_LOCAL_PORT:19000" >"$OUT/port-forward.log" 2>&1 &
PIDS+=($!)
ADMIN="http://127.0.0.1:$ADMIN_LOCAL_PORT"
for _ in $(seq 1 40); do curl -s -o /dev/null "$ADMIN/ready" && break; sleep 0.25; done

# Envoy counter by exact name; absent (deferred stats: created on first use) = 0.
stat() {
  local re
  re="^$(printf '%s' "$1" | sed 's/\./\\./g')\$"
  local v
  v="$(curl -s --get --data-urlencode "filter=$re" "$ADMIN/stats" | awk -F': ' 'NR==1{print $2}')"
  echo "${v:-0}"
}
snapshot() {
  echo "$(stat "$LISTENER_PREFIX.downstream_rq_5xx") $(stat "$ROUTE_CLUSTER.upstream_rq_5xx") $(stat "$ROUTE_CLUSTER.upstream_rq_retry") $(stat "$ROUTE_CLUSTER.upstream_rq_total") $(stat "$LISTENER_PREFIX.downstream_rq_total")"
}

# --- 1. bad canary --------------------------------------------------------------------------
echo
echo "==> 1/6 bad canary: PG_STATEMENT_TIMEOUT_MS=1"
CHANGED=1
k -n movies set env deploy/movies-api-canary PG_STATEMENT_TIMEOUT_MS=1
if ! k -n movies rollout status deploy/movies-api-canary --timeout=90s; then
  echo "FINDING: the bad canary pod never became Ready (/readyz fails with a 1 ms statement timeout)."
  k -n movies get pods -l app.kubernetes.io/component=api-canary -o wide
  exit 0
fi
sleep 5
CANARY_IP="$(k -n movies get pod -l app.kubernetes.io/component=api-canary --field-selector=status.phase=Running \
  --sort-by=.metadata.creationTimestamp -o jsonpath='{.items[-1:].status.podIP}')"
echo "canary pod IP: $CANARY_IP"

echo
echo "==> 2/6 smoke via x-canary (expect 5xx on by-id; list may be served from Redis)"
ID="$(curl -sk "$BASE_URL/v1/movies?limit=1" | grep -o '"id":"[^"]*"' | head -n 1 | cut -d'"' -f4)"
printf 'by id ×5: '
for _ in 1 2 3 4 5; do curl -sk -o /dev/null -w '%{http_code} ' -H 'x-canary: always' "${CANARY_HEADERS[@]}" "$BASE_URL/v1/movies/$ID"; done
printf '\nlist ×5:  '
for _ in 1 2 3 4 5; do curl -sk -o /dev/null -w '%{http_code} ' -H 'x-canary: always' "${CANARY_HEADERS[@]}" "$BASE_URL/v1/movies?limit=20"; done
echo
curl -sk -H 'x-canary: always' "${CANARY_HEADERS[@]}" "$BASE_URL/v1/movies/$ID" >"$OUT/smoke-body.json"; echo "body: $(head -c 200 "$OUT/smoke-body.json")"

# --- 3. load + phases -----------------------------------------------------------------------
echo
echo "==> 3/6 k6 (5 min) + Envoy access log → $OUT"
k -n envoy-gateway-system logs -f "$ENVOY_POD" -c envoy --since=1s >"$OUT/envoy-access.log" 2>&1 &
PIDS+=($!)
npm run k6:rollout -- -e DURATION=5m -e RUN_LABEL=p10-6-c >"$OUT/k6.log" 2>&1 &
K6_PID=$!
PIDS+=("$K6_PID")
T0=$SECONDS
at() { local wait=$(( $1 - (SECONDS - T0) )); (( wait > 0 )) && sleep "$wait"; }

at 30
S0="$(snapshot)"; echo "$(now) phase A: canary weight $CANARY_WEIGHT, no retries"
set_weight "$CANARY_WEIGHT" >/dev/null

at 120
S1="$(snapshot)"; echo "$(now) phase B: retry policy applied"
k apply -f deploy/k8s/gateway/backend-traffic-policy.yaml
sleep 2
k -n movies get backendtrafficpolicy movies-api-reads \
  -o jsonpath='{range .status.ancestors[*]}{range .conditions[*]}  {.type}={.status}/{.reason}{"\n"}{end}{end}'

at 210
S2="$(snapshot)"
ROLLBACK_AT="$(now)"; echo "$ROLLBACK_AT rollback: canary weight 0"
set_weight 0 >/dev/null

echo "==> 4/6 waiting for k6"
wait "$K6_PID"; echo "k6 exit code: $? (thresholds fail by design: phase A has client 5xx)"
S3="$(snapshot)"

# --- 5. report ------------------------------------------------------------------------------
echo
echo "==> 5/6 per phase (Envoy counters: client 5xx | upstream 5xx of reads | retries | upstream rq | client rq)"
diff_line() {
  local name="$1" a b
  read -r -a a <<<"$2"; read -r -a b <<<"$3"
  printf '%-26s client_5xx=%-6s upstream_5xx=%-6s retries=%-6s upstream_rq=%-7s client_rq=%s\n' "$name" \
    $(( b[0]-a[0] )) $(( b[1]-a[1] )) $(( b[2]-a[2] )) $(( b[3]-a[3] )) $(( b[4]-a[4] ))
}
diff_line "A 10%, no retries (90 s)" "$S0" "$S1"
diff_line "B 10%, retries (90 s)" "$S1" "$S2"
diff_line "C after rollback" "$S2" "$S3"

echo
echo "--- rollback: patch at $ROLLBACK_AT; last request Envoy sent to the canary ($CANARY_IP):"
grep "\"upstream_host\":\"$CANARY_IP:3000\"" "$OUT/envoy-access.log" | tail -n 1 \
  | grep -oE '"(start_time|response_code|route_name)":[^,]*' | paste -sd' ' - || echo "(none in the log)"
echo "--- canary requests after the rollback patch (count of access-log lines with start_time > patch):"
grep "\"upstream_host\":\"$CANARY_IP:3000\"" "$OUT/envoy-access.log" \
  | grep -oE '"start_time":"[^"]*"' | cut -d'"' -f4 | awk -v t="$ROLLBACK_AT" '$0 > t' | wc -l

echo
echo "==> 6/6 k6 summary"
grep -E '^(scenario|window|requests|latency|failures|summary|ok |FAIL)' "$OUT/k6.log" || tail -n 15 "$OUT/k6.log"

restore
echo
echo "Retry policy stays applied (resting state, in deploy/k8s/gateway/kustomization.yaml)."
echo "All output: $OUT"
