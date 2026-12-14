#!/usr/bin/env bash
# P10.6 b — apply the split HTTPRoute (rules default / canary-header / reads / slow, with
# timeouts) under k6 load and check the result. Run by the owner from the repo root:
#
#   bash deploy/k8s/gateway/drills/p10-6-b-timeouts.sh
#
# What it does (one terminal, ~3.5 min):
#   1. server dry-run of deploy/k8s/gateway (aborts before any change if it fails);
#   2. starts `npm run k6:rollout` (100 req/s × 3 min via Envoy) in the background;
#   3. at +30 s applies deploy/k8s/gateway (the route change happens under load);
#   4. route status per parent; Envoy route timeouts + cluster names (admin port-forward);
#   5. 5 × GET /v1/movies with `x-canary: always` + `x-canary-key` → must land on the canary
#      cluster (2026-12-14: needs `export CANARY_KEY`, scripts/lib/canary-key.sh);
#   6. one timed POST /v1/agent/ask (needs Ollama) → expected 200 (or the app's own error),
#      not the edge 504 at 15 s;
#   7. waits for k6 and prints its summary (pass = 0 failed).
# Changes: only the HTTPRoute movies-api (rollback: `git checkout <prev> -- deploy/k8s/gateway/http-route.yaml`
# and apply again). Output files: a fresh directory under $TMPDIR (printed at the end).
set -uo pipefail
# P12.5: POST /v1/agent/ask needs a session (viewer+) — AUTH_EMAIL + exported AUTH_PASSWORD
# (scripts/lib/auth-session.sh); the kind api pods use the host DB (CLI-created user).
source "$(dirname "$0")/../../../../scripts/lib/auth-session.sh"
source "$(dirname "$0")/../../../../scripts/lib/canary-key.sh"
canary_key_init || exit 1 # fail before any change if CANARY_KEY is unset

CTX="${CTX:-kind-movies}"
BASE_URL="${BASE_URL:-https://127.0.0.1:8443}"
ADMIN_LOCAL_PORT="${ADMIN_LOCAL_PORT:-19100}"
APPLY_AFTER_S="${APPLY_AFTER_S:-30}"
QUESTION="${QUESTION:-List three movies, then show the full details of the first one.}"

k() { kubectl --context "$CTX" "$@"; }

if ! kubectl config get-contexts "$CTX" >/dev/null 2>&1; then
  echo "kube context $CTX not found" >&2
  exit 1
fi
if [[ ! -f deploy/k8s/gateway/kustomization.yaml ]]; then
  echo "run from the repo root" >&2
  exit 1
fi

OUT="$(mktemp -d "${TMPDIR:-/tmp}/p10-6-b.XXXXXX")"
PIDS=()
# ${arr[@]+...}: macOS /bin/bash 3.2 treats an empty array as unbound under `set -u`.
cleanup() { for p in ${PIDS[@]+"${PIDS[@]}"}; do kill "$p" 2>/dev/null; done; canary_key_cleanup; }
trap cleanup EXIT

ENVOY_POD="$(k -n envoy-gateway-system get pod \
  -l gateway.envoyproxy.io/owning-gateway-name=movies,gateway.envoyproxy.io/owning-gateway-namespace=gateway \
  -o jsonpath='{.items[0].metadata.name}')"
[[ -n "$ENVOY_POD" ]] || { echo "Envoy pod of gateway/movies not found" >&2; exit 1; }

echo "==> 1/7 server dry-run of deploy/k8s/gateway"
if ! k apply --dry-run=server -k deploy/k8s/gateway 2>&1 | tee "$OUT/dry-run.txt"; then
  echo "dry-run failed — nothing applied" >&2
  exit 1
fi
if grep -qi 'error' "$OUT/dry-run.txt"; then
  echo "dry-run reported an error — nothing applied" >&2
  exit 1
fi

echo
echo "==> 2/7 k6 rollout.ts in the background (log: $OUT/k6.log)"
npm run k6:rollout -- -e RUN_LABEL=p10-6-b >"$OUT/k6.log" 2>&1 &
K6_PID=$!
PIDS+=("$K6_PID")

sleep "$APPLY_AFTER_S"
echo
echo "==> 3/7 apply deploy/k8s/gateway at $(date -u +%H:%M:%S) UTC"
k apply -k deploy/k8s/gateway 2>&1 | tee "$OUT/apply.txt"
sleep 5

echo
echo "==> 4/7 route status + Envoy config"
k -n movies get httproute movies-api -o jsonpath='{range .status.parents[*]}{.parentRef.sectionName}: {range .conditions[*]}{.type}={.status}/{.reason} {end}{"\n"}{end}'
k -n envoy-gateway-system port-forward "pod/$ENVOY_POD" "$ADMIN_LOCAL_PORT:19000" >"$OUT/port-forward.log" 2>&1 &
PIDS+=($!)
for _ in $(seq 1 40); do
  curl -s -o /dev/null "http://127.0.0.1:$ADMIN_LOCAL_PORT/ready" && break
  sleep 0.25
done
ADMIN="http://127.0.0.1:$ADMIN_LOCAL_PORT"
curl -s "$ADMIN/config_dump?resource=dynamic_route_configs" >"$OUT/routes.json"
echo "--- route timeouts (expect 10s ×2 rules, 160s ×2 rules; one line per match):"
grep -E '"(name|timeout)"' "$OUT/routes.json" | grep -E 'movies-api/rule|"timeout"' | sed 's/^ *//'
echo "--- Envoy clusters of the route (membership = endpoints):"
curl -s --get --data-urlencode 'filter=^cluster\.httproute/movies/movies-api/.*\.membership_total$' "$ADMIN/stats"

echo
echo "==> 5/7 5 × GET /v1/movies with x-canary: always + x-canary-key"
CANARY_BEFORE="$(curl -s --get --data-urlencode 'filter=^cluster\.httproute/movies/movies-api/rule/1\.upstream_rq_total$' "$ADMIN/stats" | awk '{print $2}')"
for _ in 1 2 3 4 5; do
  curl -sk -o /dev/null -w '%{http_code} ' -H 'x-canary: always' "${CANARY_HEADERS[@]}" "$BASE_URL/v1/movies?limit=1"
done
echo
CANARY_AFTER="$(curl -s --get --data-urlencode 'filter=^cluster\.httproute/movies/movies-api/rule/1\.upstream_rq_total$' "$ADMIN/stats" | awk '{print $2}')"
echo "rule/1 (canary-header) upstream_rq_total: ${CANARY_BEFORE:-absent} → ${CANARY_AFTER:-absent} (expect +5)"

echo
echo "==> 6/7 timed POST /v1/agent/ask (max 200 s)"
START="$(date -u +%H:%M:%S)"
auth_login "$BASE_URL" -k || exit 1
RESULT="$(curl -sk --max-time 200 -o "$OUT/agent-body.json" \
  -w '%{http_code} %{time_total}' \
  "${AUTH_HEADERS[@]}" -H 'content-type: application/json' \
  --data "{\"question\":\"$QUESTION\"}" \
  "$BASE_URL/v1/agent/ask")" || RESULT="$RESULT (curl exit $?)"
echo "started $START UTC → http_code time_total: $RESULT"
echo "--- response body (first 400 chars):"
head -c 400 "$OUT/agent-body.json"; echo
auth_logout "$BASE_URL" -k

echo
echo "==> 7/7 waiting for k6"
wait "$K6_PID"
echo "k6 exit code: $?"
grep -E '^(scenario|window|requests|latency|failures|summary|ok |FAIL|✗)' "$OUT/k6.log" || tail -n 15 "$OUT/k6.log"

echo
echo "All output: $OUT"
