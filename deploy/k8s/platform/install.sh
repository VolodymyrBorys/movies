#!/usr/bin/env bash
# P10.2 / P10.3 — install cluster platform components from pinned upstream release manifests.
#
# P11.2 (2026-12-08): these objects are now managed by OpenTofu (infra/envs/kind/platform.tf,
# imported, same field manager). Use this script only to bootstrap a FRESH cluster (it also runs
# the certgen Job that Tofu does not manage), then `tofu apply`. Upgrades go through Tofu: bump
# the version + sha256 there (and here, while this script exists).
#
#   deploy/k8s/platform/install.sh               # from any cwd; context must be kind-movies
#
# Envoy Gateway v1.9.4 `install.yaml` (P10.2): the controller (namespace envoy-gateway-system),
# its RBAC, the certgen Job and the Gateway API CRDs v1.6.1 — EXPERIMENTAL channel (the bundle's
# choice; our manifests use standard-channel fields only). Gateway API CRDs come only from this
# bundle, never installed separately (decision 2 of P10): two sources would fight over the same CRDs.
#
# cert-manager v1.21.3 `cert-manager.yaml` (P10.3): 6 CRDs, namespace cert-manager, Deployments
# cert-manager (controller), cert-manager-cainjector (writes the webhook's caBundle),
# cert-manager-webhook (validates/defaults Issuer/Certificate). v1.21 supports k8s 1.33–1.36
# (v1.20 stops at 1.35; our nodes are v1.36.4). Installed with default flags: no gateway-shim
# (`--enable-gateway-api`) — our Certificates are explicit objects (deploy/k8s/gateway/pki.yaml).
#
# Why each step:
# - pinned URL + sha256: the same bytes on every run; a moved tag or a tampered download stops
#   the script before anything reaches the cluster. The hashes are GitHub's published asset
#   digests (release API, 2026-12-07), re-computed locally from the downloads. Both files are
#   verified before anything is applied.
# - `apply --server-side`: install.yaml is 4 MB, cert-manager.yaml 1 MB; client-side apply stores
#   the whole object in the last-applied annotation (256 KB limit) and fails on the large CRDs.
#   Server-side apply tracks field ownership instead (managedFields). No --force-conflicts: on a
#   re-run a conflict means someone else owns a field — we want to see that, not overwrite it.
# - The manifests are downloaded to a temp dir, never committed (unreviewable diffs).
#
# Webhook race (cert-manager): the webhook Deployment can be Available before cainjector has
# written the caBundle into the ValidatingWebhookConfiguration. An Issuer/Certificate applied in
# that window fails with an x509 / "failed calling webhook" error → wait a few seconds and
# re-apply (`kubectl apply -k deploy/k8s/gateway` is idempotent). Not retried here: the script
# applies no cert-manager objects.
#
# Re-running is idempotent (same bytes, same field manager). Upgrade = new version + hash here.
# Uninstall: `kubectl delete -f <the same manifest>` — deletes the CRDs and with them every
# Gateway/HTTPRoute (Envoy Gateway) or Issuer/Certificate (cert-manager) in the cluster. The
# certificate Secrets stay (cert-manager does not own them by default).
#
# LAB: simplified — production would mirror the images into its own registry (both controllers
# are image tags here; the Envoy image is digest-pinned by Envoy Gateway itself) and install
# via CD (Argo CD / Flux) with the same pin.
set -euo pipefail

EG_VERSION="v1.9.4"
EG_SHA256="0581247f7c182db57365b1585f84f4b370c06db0088cf612e41e96788452051d"
EG_URL="https://github.com/envoyproxy/gateway/releases/download/${EG_VERSION}/install.yaml"

CM_VERSION="v1.21.3"
CM_SHA256="c04a51295adda2b1a775146751f973e787190778c7f35180861d9678876e5c74"
CM_URL="https://github.com/cert-manager/cert-manager/releases/download/${CM_VERSION}/cert-manager.yaml"

FIELD_MANAGER="movies-platform-install"
ROLLOUT_TIMEOUT="${ROLLOUT_TIMEOUT:-180s}"

EXPECTED_CONTEXT="${KUBE_CONTEXT:-kind-movies}"
context="$(kubectl config current-context)"
if [[ "$context" != "$EXPECTED_CONTEXT" ]]; then
  echo "refusing to install: current context is '$context', expected '$EXPECTED_CONTEXT' (set KUBE_CONTEXT to override)" >&2
  exit 2
fi

tmp="$(mktemp -d)"
trap 'rm -rf "$tmp"' EXIT

echo "==> 1/5 download + verify Envoy Gateway ${EG_VERSION} and cert-manager ${CM_VERSION}"
curl -fsSL --retry 3 -o "$tmp/install.yaml" "$EG_URL"
curl -fsSL --retry 3 -o "$tmp/cert-manager.yaml" "$CM_URL"
# shasum ships with macOS (and with perl on most Linux distributions).
echo "${EG_SHA256}  $tmp/install.yaml" | shasum -a 256 -c -
echo "${CM_SHA256}  $tmp/cert-manager.yaml" | shasum -a 256 -c -

echo "==> 2/5 server-side apply Envoy Gateway"
kubectl apply --server-side --field-manager="$FIELD_MANAGER" -f "$tmp/install.yaml"

echo "==> 3/5 wait for the Envoy Gateway controller"
# Not waiting on the certgen Job: it has ttlSecondsAfterFinished 30 and may already be gone.
# The controller mounts the certificates certgen creates, so Available implies certgen ran.
kubectl -n envoy-gateway-system rollout status deploy/envoy-gateway --timeout="$ROLLOUT_TIMEOUT"

echo "==> 4/5 server-side apply cert-manager"
kubectl apply --server-side --field-manager="$FIELD_MANAGER" -f "$tmp/cert-manager.yaml"

echo "==> 5/5 wait for cert-manager (controller, cainjector, webhook)"
for d in cert-manager cert-manager-cainjector cert-manager-webhook; do
  kubectl -n cert-manager rollout status "deploy/$d" --timeout="$ROLLOUT_TIMEOUT"
done
echo "Envoy Gateway ${EG_VERSION} and cert-manager ${CM_VERSION} installed"
