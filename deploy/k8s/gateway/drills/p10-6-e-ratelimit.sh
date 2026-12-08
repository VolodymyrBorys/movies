#!/usr/bin/env bash
# P10.6 e — edge local rate limit under load. Run by the owner from the repo root (~3 min):
#
#   bash deploy/k8s/gateway/drills/p10-6-e-ratelimit.sh
#
# 1. applies deploy/k8s/gateway/backend-traffic-policy.yaml (resting state: 1000 req/s on the
#    `reads` and `default` rules) — server dry-run first;
# 2. lowers the `reads` limit to 300 req/s (kubectl patch; restored to the file's 1000 on exit);
# 3. k6 rollout.ts at 400 req/s × 2 min (all GET /v1/movies* → rule `reads`);
# 4. during the load: response headers of a rate-limited request, and 20 requests to
#    /v1/review-jobs/<unknown id> (the rule's OTHER match): 404 = separate bucket per match,
#    429 = one bucket per rule;
# 5. Envoy counters: client 2xx / 4xx, requests that reached the api, local rate-limit stats;
#    access log: 429 count + response_flags.
# Expected (hypothesis): ≈ 100 req/s answered 429 by Envoy, ≈ 300 req/s reach the api.
# No database writes.
set -uo pipefail

CTX="${CTX:-kind-movies}"
BASE_URL="${BASE_URL:-https://127.0.0.1:8443}"
ADMIN_LOCAL_PORT="${ADMIN_LOCAL_PORT:-19100}"
RATE="${RATE:-400}"
LIMIT="${LIMIT:-300}"
DURATION="${DURATION:-2m}"
POLICY_FILE=deploy/k8s/gateway/backend-traffic-policy.yaml
ROUTE_CLUSTER="cluster.httproute/movies/movies-api/rule/2"
LISTENER_PREFIX="http.https-10443"

k() { kubectl --context "$CTX" "$@"; }
kubectl config get-contexts "$CTX" >/dev/null 2>&1 || { echo "kube context $CTX not found" >&2; exit 1; }
[[ -f "$POLICY_FILE" ]] || { echo "run from the repo root" >&2; exit 1; }

OUT="$(mktemp -d "${TMPDIR:-/tmp}/p10-6-e.XXXXXX")"
PIDS=()
LOWERED=0
cleanup() {
  if [[ "$LOWERED" == 1 ]]; then
    k apply -f "$POLICY_FILE" >/dev/null && echo "(reads limit restored from $POLICY_FILE)" \
      || echo "!! restore FAILED — run: kubectl --context $CTX apply -f $POLICY_FILE" >&2
  fi
  for p in ${PIDS[@]+"${PIDS[@]}"}; do kill "$p" 2>/dev/null; done
}
trap cleanup EXIT

echo "==> 1/5 apply the policies (resting state)"
k apply --dry-run=server -f "$POLICY_FILE" || exit 1
k apply -f "$POLICY_FILE"
sleep 3
for p in movies-api-reads movies-api-default; do
  printf '%s: ' "$p"
  k -n movies get backendtrafficpolicy "$p" -o jsonpath='{range .status.ancestors[*]}{range .conditions[*]}{.type}={.status}/{.reason} {end}{end}'
  echo
done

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
snapshot() {
  echo "$(stat "$LISTENER_PREFIX.downstream_rq_2xx") $(stat "$LISTENER_PREFIX.downstream_rq_4xx") $(stat "$ROUTE_CLUSTER.upstream_rq_total") $SECONDS"
}

echo
echo "==> 2/5 lower the reads limit to $LIMIT req/s"
LOWERED=1
k -n movies patch backendtrafficpolicy movies-api-reads --type=json \
  -p "[{\"op\":\"replace\",\"path\":\"/spec/rateLimit/local/rules/0/limit/requests\",\"value\":$LIMIT}]"
sleep 3
echo "--- Envoy route config mentions of local rate limit (token bucket):"
curl -s "$ADMIN/config_dump?resource=dynamic_route_configs" >"$OUT/routes.json"
grep -nE '"(max_tokens|tokens_per_fill|fill_interval)"' "$OUT/routes.json" | sed 's/^ *//' | head -n 12

echo
echo "==> 3/5 k6 $RATE req/s × $DURATION (log: $OUT/k6.log)"
k -n envoy-gateway-system logs -f "$ENVOY_POD" -c envoy --since=1s >"$OUT/envoy-access.log" 2>&1 &
PIDS+=($!)
S0="$(snapshot)"
npm run k6:rollout -- -e RATE="$RATE" -e DURATION="$DURATION" -e RUN_LABEL=p10-6-e >"$OUT/k6.log" 2>&1 &
K6_PID=$!
PIDS+=("$K6_PID")
sleep 30

echo
echo "==> 4/5 during the load"
echo "--- headers of requests until one is rate-limited:"
for _ in $(seq 1 50); do
  curl -sk -D "$OUT/hdr.txt" -o "$OUT/hdr-body.txt" "$BASE_URL/v1/movies?limit=1"
  if head -n 1 "$OUT/hdr.txt" | grep -q ' 429'; then
    grep -iE '^(HTTP|x-envoy-ratelimited|x-ratelimit|retry-after|content-type)' "$OUT/hdr.txt"
    echo "body: $(head -c 120 "$OUT/hdr-body.txt")"
    break
  fi
done
echo "--- 20 × GET /v1/review-jobs/<unknown id> (other match of rule reads): status counts"
for _ in $(seq 1 20); do
  curl -sk -o /dev/null -w '%{http_code}\n' "$BASE_URL/v1/review-jobs/00000000-0000-4000-8000-000000000000"
done | sort | uniq -c

wait "$K6_PID"; echo "k6 exit code: $? (429s count as failed checks)"
S1="$(snapshot)"

echo
echo "==> 5/5 results"
read -r -a a <<<"$S0"; read -r -a b <<<"$S1"
dur=$(( b[3]-a[3] ))
printf 'window %s s: client 2xx=%s 4xx=%s, reached api (reads cluster)=%s → per s: 2xx %s, 4xx %s, api %s\n' \
  "$dur" $(( b[0]-a[0] )) $(( b[1]-a[1] )) $(( b[2]-a[2] )) \
  $(( (b[0]-a[0]) / dur )) $(( (b[1]-a[1]) / dur )) $(( (b[2]-a[2]) / dur ))
echo "--- Envoy local rate-limit stats:"
curl -s "$ADMIN/stats" | grep -iE 'local_rate_limit|ratelimit' | grep -v ': 0$' | head -n 15
echo "--- access log: response_code / response_flags of 429s"
grep '"response_code":429' "$OUT/envoy-access.log" | grep -oE '"response_flags":"[^"]*"' | sort | uniq -c
echo "429 lines: $(grep -c '"response_code":429' "$OUT/envoy-access.log")   all lines: $(wc -l <"$OUT/envoy-access.log")"
echo
grep -E '^(scenario|window|requests|latency|failures|summary|ok |FAIL)' "$OUT/k6.log" || tail -n 15 "$OUT/k6.log"

echo
echo "All output: $OUT"
