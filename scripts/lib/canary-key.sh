# Canary key for drill scripts (2026-12-14): `x-canary: always` needs `x-canary-key` at the edge
# (deploy/k8s/gateway/canary-security-policy.yaml); without it Envoy answers 401.
#
#   source "$(dirname "$0")/../../../../scripts/lib/canary-key.sh"   # from deploy/k8s/gateway/drills
#   canary_key_init || exit 1
#   curl … -H 'x-canary: always' "${CANARY_HEADERS[@]}" …
#   canary_key_cleanup                                                 # in the script's EXIT trap
#
# The key comes from the environment, never from arguments (shell history, `ps`). Load it from
# the Secret without printing it:
#   export CANARY_KEY="$(kubectl --context kind-movies -n movies get secret canary-access-keys \
#     -o jsonpath='{.data.drills}' | base64 -d)"
# It is written to a 0600 temp file and passed as `curl -H @file`, so it never appears in argv.
# LAB: simplified — the exported variable is still visible in the environment of child
# processes; the file is removed by canary_key_cleanup (call it from the EXIT trap).

CANARY_HEADERS=()
CANARY_KEY_FILE=""

canary_key_init() {
  : "${CANARY_KEY:?export CANARY_KEY (Secret movies/canary-access-keys, key drills) — see scripts/lib/canary-key.sh}"
  CANARY_KEY_FILE="$(mktemp "${TMPDIR:-/tmp}/canary-key.XXXXXX")" || { echo "canary_key_init: mktemp failed" >&2; return 1; }
  chmod 600 "$CANARY_KEY_FILE"
  printf 'x-canary-key: %s\n' "$CANARY_KEY" >"$CANARY_KEY_FILE"
  CANARY_HEADERS=(-H "@$CANARY_KEY_FILE")
}

canary_key_cleanup() {
  if [ -n "$CANARY_KEY_FILE" ]; then rm -f "$CANARY_KEY_FILE"; fi
  CANARY_KEY_FILE=""
  CANARY_HEADERS=()
}
