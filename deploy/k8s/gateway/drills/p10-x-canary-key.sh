#!/usr/bin/env bash
# 2026-12-14 (P10 open item 2, option A) — prove the `x-canary` restriction at the edge:
# api-key auth (canary-security-policy.yaml) + rate limit 10 req/s per match
# (backend-traffic-policy.yaml movies-api-canary). Run by the owner from the repo root AFTER
# deploy/k8s/gateway is applied (under load: drills/p10-6-b-timeouts.sh applies it under k6):
#
#   export CANARY_KEY="$(kubectl --context kind-movies -n movies get secret canary-access-keys \
#     -o jsonpath='{.data.drills}' | base64 -d)"
#   bash deploy/k8s/gateway/drills/p10-x-canary-key.sh                 # read-only checks
#   FAIL_CLOSED=1 bash deploy/k8s/gateway/drills/p10-x-canary-key.sh   # + deletes/recreates the Secret
#
# Checks (expected):
#   1. `x-canary` without key → 401; wrong key → 401; neither reaches the canary (rule/1 +0)
#   2. right key × 5 → 200, rule/1 upstream_rq_total +5
#   3. no `x-canary` → 200 from stable, no key needed
#   4. burst 30 × right key on one match → some 429 (bucket 10/s)
#   5. 20 × no key (401), then 1 × right key: 429 = rejected requests consume tokens (finding)
#   6. config_dump: which routes carry api_key_auth / local_ratelimit (rule/1 only)
#   7. canary logs: neither the key value nor the header name `x-canary-key` (sanitize)
#   8. FAIL_CLOSED=1 only: Secret deleted → right key must NOT get 200 (fail closed); Secret
#      recreated from $CANARY_KEY (key `drills` only) → 200 again. The trap recreates it on exit.
# Changes: nothing, unless FAIL_CLOSED=1 (Secret canary-access-keys, restored at the end).
set -uo pipefail
source "$(dirname "$0")/../../../../scripts/lib/canary-key.sh"
canary_key_init || exit 1

CTX="${CTX:-kind-movies}"
BASE_URL="${BASE_URL:-https://127.0.0.1:8443}"
ADMIN_LOCAL_PORT="${ADMIN_LOCAL_PORT:-19100}"
FAIL_CLOSED="${FAIL_CLOSED:-0}"
CANARY_CLUSTER="cluster.httproute/movies/movies-api/rule/1" # rule canary-header

k() { kubectl --context "$CTX" "$@"; }

kubectl config get-contexts "$CTX" >/dev/null 2>&1 || { echo "kube context $CTX not found" >&2; exit 1; }
[[ -f deploy/k8s/gateway/canary-security-policy.yaml ]] || { echo "run from the repo root" >&2; exit 1; }

OUT="$(mktemp -d "${TMPDIR:-/tmp}/p10-x-canary-key.XXXXXX")"
PIDS=()
SECRET_DELETED=0
KEY_VALUE_FILE=""

recreate_secret() {
  # From $CANARY_KEY via a 0600 file (never argv). Only the key `drills` — the Secret holds
  # nothing else in this lab.
  KEY_VALUE_FILE="$(mktemp "${TMPDIR:-/tmp}/canary-key-value.XXXXXX")"
  chmod 600 "$KEY_VALUE_FILE"
  printf '%s' "$CANARY_KEY" >"$KEY_VALUE_FILE"
  k -n movies create secret generic canary-access-keys --from-file=drills="$KEY_VALUE_FILE"
  local rc=$?
  rm -f "$KEY_VALUE_FILE"; KEY_VALUE_FILE=""
  return $rc
}

cleanup() {
  if [[ "$SECRET_DELETED" == 1 ]]; then
    echo "==> restore: recreating Secret canary-access-keys"
    recreate_secret || echo "!! Secret restore FAILED — recreate it (see canary-security-policy.yaml)" >&2
  fi
  [[ -n "$KEY_VALUE_FILE" ]] && rm -f "$KEY_VALUE_FILE"
  for p in ${PIDS[@]+"${PIDS[@]}"}; do kill "$p" 2>/dev/null; done
  canary_key_cleanup
}
trap cleanup EXIT

# --- preconditions --------------------------------------------------------------------------
k -n movies get secret canary-access-keys -o name >/dev/null \
  || { echo "Secret movies/canary-access-keys missing — create it first" >&2; exit 1; }
k -n movies rollout status deploy/movies-api-canary --timeout=10s >/dev/null \
  || { echo "canary not Ready — apply deploy/k8s/canary first" >&2; exit 1; }
echo "==> SecurityPolicy / BackendTrafficPolicy status"
k -n movies get securitypolicy movies-api-canary-key \
  -o jsonpath='{range .status.ancestors[*]}{range .conditions[*]}{.type}={.status}/{.reason} {end}{"\n"}{end}'
k -n movies get backendtrafficpolicy movies-api-canary \
  -o jsonpath='{range .status.ancestors[*]}{range .conditions[*]}{.type}={.status}/{.reason} {end}{"\n"}{end}'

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
  local re v
  re="^$(printf '%s' "$1" | sed 's/\./\\./g')\$"
  v="$(curl -s --get --data-urlencode "filter=$re" "$ADMIN/stats" | awk -F': ' 'NR==1{print $2}')"
  echo "${v:-0}"
}
canary_total() { stat "$CANARY_CLUSTER.upstream_rq_total"; }
# One request; prints the status code. Extra args = extra curl args.
code() { curl -sk -o /dev/null -w '%{http_code}' --max-time 10 "$@" "$BASE_URL/v1/movies?limit=1"; }
codes() { local n="$1" i; shift; for ((i = 0; i < n; i++)); do printf '%s ' "$(code "$@")"; done; echo; }

WRONG_FILE="$(mktemp "${TMPDIR:-/tmp}/canary-wrong.XXXXXX")"
printf 'x-canary-key: %s\n' "wrong-$(date +%s)" >"$WRONG_FILE"

echo
echo "==> 1/8 x-canary without key, with a wrong key (expect 401, rule/1 +0)"
B="$(canary_total)"
printf 'no key ×3:    '; codes 3 -H 'x-canary: always'
printf 'wrong key ×3: '; codes 3 -H 'x-canary: always' -H "@$WRONG_FILE"
rm -f "$WRONG_FILE"
A="$(canary_total)"; echo "rule/1 upstream_rq_total: $B → $A (expect +0)"
curl -sk -H 'x-canary: always' "$BASE_URL/v1/movies?limit=1" -D "$OUT/401-headers.txt" -o "$OUT/401-body.txt"
echo "401 body: $(head -c 200 "$OUT/401-body.txt"); www-authenticate: $(grep -i '^www-authenticate' "$OUT/401-headers.txt" | tr -d '\r')"

sleep 2
echo
echo "==> 2/8 right key ×5 (expect 200, rule/1 +5)"
B="$(canary_total)"
printf 'right key ×5: '; codes 5 -H 'x-canary: always' "${CANARY_HEADERS[@]}"
A="$(canary_total)"; echo "rule/1 upstream_rq_total: $B → $A (expect +5)"

echo
echo "==> 3/8 no x-canary (expect 200 from stable, rule/1 +0)"
B="$(canary_total)"
printf 'plain ×3: '; codes 3
A="$(canary_total)"; echo "rule/1 upstream_rq_total: $B → $A (expect +0)"

sleep 2
echo
echo "==> 4/8 burst 30 × right key on GET /v1/movies (bucket 10/s → expect some 429)"
BURST="$(codes 30 -H 'x-canary: always' "${CANARY_HEADERS[@]}")"
echo "$BURST"
echo "200: $(grep -o '200' <<<"$BURST" | wc -l | tr -d ' ')  429: $(grep -o '429' <<<"$BURST" | wc -l | tr -d ' ')"

sleep 2
echo
echo "==> 5/8 do 401s consume tokens? 20 × no key, then 1 × right key"
printf 'no key ×20: '; codes 20 -H 'x-canary: always'
printf 'right key:  %s  (429 = rejected requests consume the bucket; 200 = auth runs first)\n' \
  "$(code -H 'x-canary: always' "${CANARY_HEADERS[@]}")"

echo
echo "==> 6/8 config_dump: routes of movies-api with api_key_auth / local_ratelimit"
curl -s "$ADMIN/config_dump?resource=dynamic_route_configs" >"$OUT/routes.json"
node -e '
const dump = JSON.parse(require("fs").readFileSync(process.argv[1], "utf8"));
const rows = [];
const walk = (o) => {
  if (Array.isArray(o)) return o.forEach(walk);
  if (o && typeof o === "object") {
    if (typeof o.name === "string" && o.name.includes("movies-api") && o.match) {
      const f = Object.keys(o.typed_per_filter_config ?? {});
      const has = (s) => f.some((k) => k.includes(s)) ? "yes" : "-";
      rows.push(`${o.name.padEnd(70)} api_key_auth=${has("api_key_auth")} local_ratelimit=${has("local_ratelimit")}`);
    }
    Object.values(o).forEach(walk);
  }
};
walk(dump);
console.log(rows.join("\n") || "no movies-api routes found (check routes.json)");
' "$OUT/routes.json"
echo "(filter chain: grep the listener dump for api_key_auth if every row says '-' — the filter may be"
echo " configured on the listener and disabled per route; full dump: $OUT/routes.json)"

echo
echo "==> 7/8 canary logs: key value and header name (expect 0 and 0)"
PATTERN_FILE="$(mktemp "${TMPDIR:-/tmp}/canary-pattern.XXXXXX")"
printf '%s\n' "$CANARY_KEY" >"$PATTERN_FILE"
k -n movies logs deploy/movies-api-canary --since=5m >"$OUT/canary.log" 2>&1
echo "key value: $(grep -c -F -f "$PATTERN_FILE" "$OUT/canary.log")  header name x-canary-key: $(grep -c 'x-canary-key' "$OUT/canary.log")"
rm -f "$PATTERN_FILE"
# The log copy stays in $OUT; it has no key (checked above) unless the check failed.

if [[ "$FAIL_CLOSED" == 1 ]]; then
  echo
  echo "==> 8/8 Secret deleted → right key must NOT get 200"
  k -n movies delete secret canary-access-keys
  SECRET_DELETED=1
  for i in $(seq 1 30); do
    C="$(code -H 'x-canary: always' "${CANARY_HEADERS[@]}")"
    echo "+${i}s right key → $C"
    [[ "$C" != "200" && "$C" != "429" ]] && break
    sleep 1
  done
  echo "--- SecurityPolicy status without the Secret:"
  k -n movies get securitypolicy movies-api-canary-key \
    -o jsonpath='{range .status.ancestors[*]}{range .conditions[*]}{.type}={.status}/{.reason}: {.message}{"\n"}{end}{end}'
  printf 'no x-canary while the Secret is missing: %s (expect 200: other rules unaffected)\n' "$(code)"
  echo "--- recreating the Secret"
  recreate_secret && SECRET_DELETED=0
  for i in $(seq 1 30); do
    C="$(code -H 'x-canary: always' "${CANARY_HEADERS[@]}")"
    echo "+${i}s right key → $C"
    [[ "$C" == "200" ]] && break
    sleep 1
  done
else
  echo
  echo "==> 8/8 skipped (FAIL_CLOSED=1 to delete and recreate the Secret)"
fi

echo
echo "All output: $OUT"
