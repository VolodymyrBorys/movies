# Session for drill scripts (P12.5): protected routes (movie writes: admin; review, RAG
# answer, agent: viewer+) need a session cookie and an allowed Origin (P12.4).
#
#   source "$(dirname "$0")/lib/auth-session.sh"      # (adjust the path from deploy/…)
#   auth_login "$BASE_URL" [extra curl args, e.g. -k]
#   curl … "${AUTH_HEADERS[@]}" -X PATCH …
#   auth_logout "$BASE_URL" [extra curl args]           # deletes the session + header file
#
# Credentials come from the environment, never from arguments (shell history, `ps`):
#   export AUTH_EMAIL=you@example.io
#   read -rs "AUTH_PASSWORD?Password: "; export AUTH_PASSWORD; echo      # zsh
# The user is created once with `npm run users:create -- you@example.io --role admin`.
#
# The token is written to a 0600 temp file and passed as `curl -H @file`, so it never
# appears in argv. LAB: simplified — the file is removed by auth_logout, not on a crash
# (it expires with the session: idle 30 min / absolute 12 h by default).
# Origin = the base URL's origin unless AUTH_ORIGIN is set (must be in AUTH_ALLOWED_ORIGINS).

auth_login() {
  local base="${1:?auth_login BASE_URL [curl args]}"
  shift
  : "${AUTH_EMAIL:?set AUTH_EMAIL (user with the role this drill needs)}"
  : "${AUTH_PASSWORD:?export AUTH_PASSWORD first (read -rs, never as an argument)}"
  command -v node >/dev/null || { echo "auth_login: node not found" >&2; return 1; }

  local origin="${AUTH_ORIGIN:-$(printf '%s' "$base" | sed -E 's#^(https?://[^/]+).*#\1#')}"
  local headers code token
  headers="$(mktemp "${TMPDIR:-/tmp}/auth-login.XXXXXX")" || { echo "auth_login: mktemp failed" >&2; return 1; }
  # JSON built by node: any character in the password is escaped correctly.
  code="$(node -e 'process.stdout.write(JSON.stringify({email: process.env.AUTH_EMAIL, password: process.env.AUTH_PASSWORD}))' \
    | curl -s -o /dev/null -D "$headers" -w '%{http_code}' --max-time 10 "$@" \
        -X POST -H 'content-type: application/json' -H "Origin: $origin" --data-binary @- "$base/v1/auth/login")"
  if [ "$code" != "200" ]; then
    rm -f "$headers"
    echo "auth_login: POST $base/v1/auth/login → HTTP $code (wrong credentials, 429 login limit, or Origin $origin not allowed)" >&2
    return 1
  fi
  token="$(sed -n 's/^[Ss]et-[Cc]ookie: __Host-sid=\([^;]*\);.*/\1/p' "$headers" | tr -d '\r')"
  rm -f "$headers"
  [ -n "$token" ] || { echo "auth_login: no __Host-sid cookie in the response" >&2; return 1; }

  # mktemp creates the file 0600 already; chmod states the intent.
  AUTH_HEADER_FILE="$(mktemp "${TMPDIR:-/tmp}/auth-session.XXXXXX")" || { echo "auth_login: mktemp failed" >&2; return 1; }
  chmod 600 "$AUTH_HEADER_FILE"
  printf 'Cookie: __Host-sid=%s\nOrigin: %s\n' "$token" "$origin" > "$AUTH_HEADER_FILE"
  AUTH_HEADERS=(-H "@$AUTH_HEADER_FILE")
  echo "auth_login: session for $AUTH_EMAIL (Origin $origin)" >&2
}

auth_logout() {
  local base="${1:?auth_logout BASE_URL [curl args]}"
  shift
  [ -n "${AUTH_HEADER_FILE:-}" ] && [ -f "$AUTH_HEADER_FILE" ] || return 0
  curl -s -o /dev/null --max-time 10 "$@" -X POST "${AUTH_HEADERS[@]}" "$base/v1/auth/logout" || true
  rm -f "$AUTH_HEADER_FILE"
  AUTH_HEADER_FILE=""
}
