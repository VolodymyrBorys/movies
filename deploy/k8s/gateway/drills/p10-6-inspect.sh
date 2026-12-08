#!/usr/bin/env bash
# P10.6 — read-only inspection of what Envoy actually got from Envoy Gateway (no changes).
# Run by the owner from the repo root:
#
#   bash deploy/k8s/gateway/drills/p10-6-inspect.sh
#
# Answers two questions from the P10.6 c run:
#   1. Retry policy accepted but 0 retries: what does the CRD say about httpStatusCodes vs
#      triggers, and is there a retry_policy on the `reads` routes in Envoy?
#   2. Canary got 6.0 % at weight 10/90: how are backendRef weights encoded — per locality
#      (one weight per backend) or per endpoint (each pod gets its backend's weight)?
set -uo pipefail

CTX="${CTX:-kind-movies}"
ADMIN_LOCAL_PORT="${ADMIN_LOCAL_PORT:-19100}"
k() { kubectl --context "$CTX" "$@"; }

OUT="$(mktemp -d "${TMPDIR:-/tmp}/p10-6-inspect.XXXXXX")"
PIDS=()
cleanup() { for p in ${PIDS[@]+"${PIDS[@]}"}; do kill "$p" 2>/dev/null; done; }
trap cleanup EXIT

echo "==> 1/4 CRD: retry.retryOn fields"
for f in backendtrafficpolicy.spec.retry.retryOn.httpStatusCodes backendtrafficpolicy.spec.retry.retryOn.triggers; do
  echo "--- $f"
  k explain "$f" 2>&1 | sed -n '/DESCRIPTION/,$p' | head -n 25
done

echo
echo "==> 2/4 policy status + current route weights"
k -n movies get backendtrafficpolicy movies-api-reads \
  -o jsonpath='{range .status.ancestors[*]}{range .conditions[*]}{.type}={.status}/{.reason}: {.message}{"\n"}{end}{end}'
k -n movies get httproute movies-api -o jsonpath='{range .spec.rules[*]}{.name}: {.backendRefs[*].weight}{"\n"}{end}'
k -n movies get pods -l 'app.kubernetes.io/component in (api,api-canary)' -o wide --no-headers | awk '{print $1, $6}'

ENVOY_POD="$(k -n envoy-gateway-system get pod \
  -l gateway.envoyproxy.io/owning-gateway-name=movies,gateway.envoyproxy.io/owning-gateway-namespace=gateway \
  -o jsonpath='{.items[0].metadata.name}')"
k -n envoy-gateway-system port-forward "pod/$ENVOY_POD" "$ADMIN_LOCAL_PORT:19000" >"$OUT/port-forward.log" 2>&1 &
PIDS+=($!)
ADMIN="http://127.0.0.1:$ADMIN_LOCAL_PORT"
for _ in $(seq 1 40); do curl -s -o /dev/null "$ADMIN/ready" && break; sleep 0.25; done

echo
echo "==> 3/4 Envoy routes of rule/2 (reads): retry_policy present?"
curl -s "$ADMIN/config_dump?resource=dynamic_route_configs" >"$OUT/routes.json"
echo "retry_policy occurrences in all routes: $(grep -c '"retry_policy"' "$OUT/routes.json")"
# Print each retry_policy block (up to 25 lines) — retry_on, num_retries, retriable_status_codes.
grep -n -A 25 '"retry_policy"' "$OUT/routes.json" | head -n 60

echo
echo "==> 4/4 endpoints and weights of the weighted clusters"
echo "--- /clusters (host::weight, host::locality):"
curl -s "$ADMIN/clusters" | grep -E '^httproute/movies/movies-api/rule/(0|2)::' | grep -E '::(weight|zone|region|sub_zone|health_flags)::' | sort
echo "--- EDS (locality + load_balancing_weight):"
curl -s "$ADMIN/config_dump?include_eds&resource=dynamic_endpoint_configs" >"$OUT/eds.json"
grep -nE '"(cluster_name|locality|region|zone|sub_zone|load_balancing_weight|value|address|port_value)"' "$OUT/eds.json" | head -n 80
echo "--- LB policy of rule/2:"
curl -s "$ADMIN/config_dump?resource=dynamic_active_clusters" >"$OUT/clusters.json"
grep -nE '"(name|lb_policy|least_request_lb_config|choice_count|locality_weighted_lb_config|weighted_cluster)"' "$OUT/clusters.json" | grep -A3 'rule/2' | head -n 10

echo
echo "All output: $OUT"
