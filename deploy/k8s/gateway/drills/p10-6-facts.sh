#!/usr/bin/env bash
# P10.6 a — facts the edge timeout/retry/rate-limit plan depends on. Read-only on the cluster
# (kubectl explain, server dry-run, Envoy admin config_dump of the ROUTES only — no secrets),
# plus ONE POST /v1/agent/ask through Envoy (local Ollama: free, but GPU-bound; needs Ollama
# running with the agent model). Run by the owner from the repo root:
#
#   bash deploy/k8s/gateway/drills/p10-6-facts.sh
#
# Answers:
#   1. Do the CRD fields the plan uses exist (HTTPRoute rule name + timeouts; BackendTrafficPolicy
#      targetRefs.sectionName, retry, rateLimit.local)?           → kubectl explain + dry-run
#   2. Which timeout / retry policy does Envoy apply on our routes today?  → config_dump
#      (no `timeout` field on a route = Envoy's default, 15 s — my understanding, checked here
#      against the agent call)
#   3. Does a slow request get an edge 504 before the app's own deadline?  → timed agent call,
#      Envoy access log (response_flags UT = upstream timeout) + app log of the same request.
#
# Output: everything is also written to a fresh directory under $TMPDIR (printed at the end).
set -uo pipefail
# P12.5: POST /v1/agent/ask needs a session (viewer+) — AUTH_EMAIL + exported AUTH_PASSWORD
# (scripts/lib/auth-session.sh); the kind api pods use the host DB (CLI-created user).
source "$(dirname "$0")/../../../../scripts/lib/auth-session.sh"

CTX="${CTX:-kind-movies}"
BASE_URL="${BASE_URL:-https://127.0.0.1:8443}"
ADMIN_LOCAL_PORT="${ADMIN_LOCAL_PORT:-19100}"
# Several tool calls → several model turns, so the run is likely longer than 15 s.
QUESTION="${QUESTION:-List three movies, then show the full details of the first one.}"

k() { kubectl --context "$CTX" "$@"; }

if ! kubectl config get-contexts "$CTX" >/dev/null 2>&1; then
  echo "kube context $CTX not found" >&2
  exit 1
fi

OUT="$(mktemp -d "${TMPDIR:-/tmp}/p10-6-facts.XXXXXX")"
PIDS=()
# ${arr[@]+...}: macOS /bin/bash 3.2 treats an empty array as unbound under `set -u`.
cleanup() { for p in ${PIDS[@]+"${PIDS[@]}"}; do kill "$p" 2>/dev/null; done; }
trap cleanup EXIT

ENVOY_POD="$(k -n envoy-gateway-system get pod \
  -l gateway.envoyproxy.io/owning-gateway-name=movies,gateway.envoyproxy.io/owning-gateway-namespace=gateway \
  -o jsonpath='{.items[0].metadata.name}')"
if [[ -z "$ENVOY_POD" ]]; then
  echo "Envoy pod of gateway/movies not found" >&2
  exit 1
fi
echo "Envoy pod: $ENVOY_POD"

echo
echo "==> 1/4 CRD fields (kubectl explain; 'does not exist' = the field is not in the installed CRD)"
for field in \
  httproute.spec.rules.name \
  httproute.spec.rules.timeouts \
  backendtrafficpolicy.spec.targetRefs.sectionName \
  backendtrafficpolicy.spec.retry \
  backendtrafficpolicy.spec.rateLimit.local \
  backendtrafficpolicy.spec.timeout.http; do
  echo "--- $field"
  k explain "$field" 2>&1 | sed -n '1,14p' | tee -a "$OUT/explain.txt"
done

echo
echo "==> 2/4 server dry-run of a BackendTrafficPolicy as the plan would write it (nothing is created)"
# sectionName `reads` does not exist yet: a dry-run checks schema + CEL only, not whether the
# target resolves. Acceptance of a per-rule policy is visible only in its status after step b.
k apply --dry-run=server -f - <<'EOF' 2>&1 | tee "$OUT/dry-run.txt"
apiVersion: gateway.envoyproxy.io/v1alpha1
kind: BackendTrafficPolicy
metadata:
  name: p10-6-dry-run
  namespace: movies
spec:
  targetRefs:
    - group: gateway.networking.k8s.io
      kind: HTTPRoute
      name: movies-api
      sectionName: reads
  retry:
    numRetries: 2
    retryOn:
      triggers: [connect-failure, reset]
      httpStatusCodes: [503]
    perRetry:
      timeout: 3s
  rateLimit:
    type: Local
    local:
      rules:
        - limit:
            requests: 300
            unit: Second
EOF

echo
echo "==> 3/4 Envoy route config (admin config_dump, dynamic_route_configs only)"
# The admin port listens on 127.0.0.1:19000 inside the pod; port-forward reaches the pod's
# loopback. Only GET of the route section — the full dump would include TLS material.
k -n envoy-gateway-system port-forward "pod/$ENVOY_POD" "$ADMIN_LOCAL_PORT:19000" >"$OUT/port-forward.log" 2>&1 &
PIDS+=($!)
for _ in $(seq 1 40); do
  curl -s -o /dev/null "http://127.0.0.1:$ADMIN_LOCAL_PORT/ready" && break
  sleep 0.25
done
if curl -s "http://127.0.0.1:$ADMIN_LOCAL_PORT/config_dump?resource=dynamic_route_configs" >"$OUT/routes.json"; then
  echo "saved $OUT/routes.json ($(wc -c <"$OUT/routes.json") bytes); route-level fields:"
  grep -nE '"(name|prefix|path|timeout|idle_timeout|retry_policy|num_retries|per_try_timeout|retry_on|cluster|weighted_clusters)"' \
    "$OUT/routes.json" | grep -v '"name": "x-' | head -n 60
  echo "--- occurrences: timeout=$(grep -c '"timeout"' "$OUT/routes.json")  retry_policy=$(grep -c '"retry_policy"' "$OUT/routes.json")"
else
  echo "config_dump failed — see $OUT/port-forward.log"
fi

echo
echo "==> 4/4 timed POST /v1/agent/ask via Envoy (max 200 s)"
k -n envoy-gateway-system logs -f "$ENVOY_POD" -c envoy --since=1s >"$OUT/envoy-access.log" 2>&1 &
PIDS+=($!)
sleep 1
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
sleep 2
echo "--- Envoy access log line(s) for the call:"
grep '/v1/agent/ask' "$OUT/envoy-access.log" | grep -oE '"(response_code|response_flags|response_code_details|duration|upstream_host|start_time)":[^,]*' || echo "(none captured)"
echo "--- app log (api + canary pods, last 5 min):"
k -n movies logs -l 'app.kubernetes.io/component in (api,api-canary)' --since=5m --prefix --max-log-requests=5 2>/dev/null \
  | grep '/v1/agent/ask' | tail -n 5 \
  | while IFS= read -r line; do
      grep -oE '(^\[[^]]*\])|"(statusCode|responseTime|msg)":[^,}]*' <<<"$line" | paste -sd' ' -
    done

echo
echo "All output: $OUT"
