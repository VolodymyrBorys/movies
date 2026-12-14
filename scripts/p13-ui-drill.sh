#!/usr/bin/env bash
# P13.7 drill — the Angular UI's same-origin path, end to end over HTTP, through the Angular dev
# server proxy (web/proxy.conf.json) exactly as the browser uses it. Run by the owner from the repo
# root with the API (`npm run dev`) and the UI (`cd web && npm start`) running:
#
#   export AUTH_EMAIL=you@example.io                          # any existing user (viewer or admin)
#   read -rs "AUTH_PASSWORD?Password: "; export AUTH_PASSWORD; echo      # zsh
#   bash scripts/p13-ui-drill.sh 2>&1 | tee docs/perf/runs/p13-7-ui-drill.txt
#
# P13.8 — the same checks through the kind edge (Envoy → nginx for the UI, → API for /v1); the
# local CA is not in the system trust store, hence -k (INSECURE=1):
#   UI_URL=https://127.0.0.1:8443 INSECURE=1 bash scripts/p13-ui-drill.sh 2>&1 | tee docs/perf/runs/p13-8-edge-drill.txt
# Over HTTPS the Secure cookie is ordinary (no localhost exception). Extra edge checks (U7):
# security headers on the app shell, cache headers, /v1 never answered by the UI.
#
# Checks (each line PASS/FAIL):
#   U1 the dev server serves the app shell (index.html) and the SPA fallback for a deep link.
#   U2 /v1 is proxied: anonymous GET /v1/auth/me → 200 {user:null} (P13 Q4), Cache-Control no-store.
#   U3 login through the proxy with Origin http://localhost:4200 → 200; the Set-Cookie reaching the
#      browser keeps __Host-sid; Path=/; Secure; HttpOnly; SameSite=Strict and has NO Domain
#      (the proxy must not rewrite cookie attributes: a Domain would void the __Host- prefix).
#   U4 the session works through the proxy: /me → the user.
#   U5 CSRF through the proxy: protected PATCH (random movie id) with the UI origin → NOT
#      CSRF_REJECTED (404 for admin / 403 FORBIDDEN for viewer: the proxy forwards Origin unchanged);
#      foreign Origin → 403 CSRF_REJECTED; no Origin → 403 CSRF_REJECTED; logout with a foreign
#      Origin → 403 and the session survives.
#   U6 logout through the proxy → 204, cookie cleared (Max-Age=0), /me → {user:null}.
#
# Side effects: one session created and deleted; failed CSRF attempts are rejected before the DB.
# The PATCH targets a random uuid, so it never writes (404 MOVIE_NOT_FOUND at most).
set -uo pipefail
export LC_ALL=C

UI_URL="${UI_URL:-http://localhost:4200}"
ORIGIN="$(printf '%s' "$UI_URL" | sed -E 's#^(https?://[^/]+).*#\1#')"
FOREIGN_ORIGIN="https://evil.example"
COOKIE=__Host-sid
CURL_TLS=()
[[ "${INSECURE:-0}" == 1 ]] && CURL_TLS=(-k)

for bin in curl node; do command -v "$bin" >/dev/null || { echo "$bin not found" >&2; exit 1; }; done
: "${AUTH_EMAIL:?set AUTH_EMAIL (an existing user)}"
: "${AUTH_PASSWORD:?export AUTH_PASSWORD first (read -rs, never as an argument)}"
curl -fsS -o /dev/null --max-time 5 ${CURL_TLS[@]+"${CURL_TLS[@]}"} "$UI_URL/" || { echo "UI dev server not reachable at $UI_URL (cd web && npm start)" >&2; exit 1; }

OUT="$(mktemp -d "${TMPDIR:-/tmp}/p13-7.XXXXXX")"
chmod 700 "$OUT"
trap 'rm -rf "$OUT"' EXIT # the session header file lives here
FAILS=0
pass() { echo "PASS $*"; }
fail() { echo "FAIL $*"; FAILS=$((FAILS + 1)); }
expect() { if [[ "$2" == "$3" ]]; then pass "$1 ($3)"; else fail "$1 (expected $2, got $3)"; fi; }
header() { sed -n "s/^$2: //Ip" "$1" | tr -d '\r' | head -1; } # header <file> <name>
code_of() { cat "$OUT/last.code"; }
body_has() { grep -q -- "$1" "$OUT/last.body"; }

# req <method> <path> [curl args] → status in $OUT/last.code, body $OUT/last.body, headers $OUT/last.h
req() {
  local method="$1" path="$2"; shift 2
  curl -s -o "$OUT/last.body" -D "$OUT/last.h" -w '%{http_code}' --max-time 10 ${CURL_TLS[@]+"${CURL_TLS[@]}"} -X "$method" "$@" "$UI_URL$path" > "$OUT/last.code"
}

echo "UI $UI_URL (origin $ORIGIN), user $AUTH_EMAIL"

# --- U1 app shell
req GET /
expect "U1 GET / serves the app" 200 "$(code_of)"
body_has '<app-root' && pass "U1 index.html contains <app-root>" || fail "U1 no <app-root> in /"
req GET /movies/00000000-0000-4000-8000-000000000000 -H 'Accept: text/html'
expect "U1 deep link falls back to index.html" 200 "$(code_of)"

# --- U7 edge only (nginx in kind; the dev server sets none of these)
if [[ "$UI_URL" == https://* ]]; then
  req GET /
  csp="$(header "$OUT/last.h" content-security-policy)"
  for d in "default-src 'self'" "script-src 'self'" "style-src 'self'" "frame-ancestors 'none'" "connect-src 'self'"; do
    [[ "; $csp;" == *"; $d;"* ]] && pass "U7 CSP has $d" || fail "U7 CSP lacks $d ($csp)"
  done
  [[ "$csp" != *unsafe-inline* ]] && pass "U7 CSP has no 'unsafe-inline'" || fail "U7 CSP allows unsafe-inline"
  expect "U7 X-Content-Type-Options" nosniff "$(header "$OUT/last.h" x-content-type-options)"
  expect "U7 index.html Cache-Control" no-cache "$(header "$OUT/last.h" cache-control)"
  asset="$(grep -o 'main-[A-Za-z0-9_-]\{8\}\.js' "$OUT/last.body" | head -1)"
  req GET "/$asset"
  expect "U7 hashed asset $asset" 200 "$(code_of)"
  expect "U7 hashed asset Cache-Control" "public, max-age=31536000, immutable" "$(header "$OUT/last.h" cache-control)"
  req GET /main-ZZZZZZZZ.js
  expect "U7 missing hashed asset is a real 404 (not index.html)" 404 "$(code_of)"
  req GET /v1/does-not-exist
  [[ "$(header "$OUT/last.h" content-type)" == application/json* ]] \
    && pass "U7 unknown /v1 path is answered by the API (JSON), not the UI" \
    || fail "U7 /v1 answered with $(header "$OUT/last.h" content-type) (code $(code_of))"
  req GET /readyz
  body_has '"status"' && pass "U7 /readyz still reaches the API through the edge" || fail "U7 /readyz: $(head -c 80 "$OUT/last.body")"
fi

# --- U2 proxy + anonymous me
req GET /v1/auth/me
expect "U2 anonymous /me through the proxy" 200 "$(code_of)"
body_has '"user":null' && pass "U2 body is {user:null}" || fail "U2 body: $(head -c 120 "$OUT/last.body")"
expect "U2 Cache-Control" "no-store" "$(header "$OUT/last.h" cache-control)"

# --- U3 login through the proxy (JSON built by node from env: password never on argv)
node -e 'process.stdout.write(JSON.stringify({email: process.env.AUTH_EMAIL, password: process.env.AUTH_PASSWORD}))' > "$OUT/login.json"
chmod 600 "$OUT/login.json"
req POST /v1/auth/login -H 'content-type: application/json' -H "Origin: $ORIGIN" --data-binary "@$OUT/login.json"
rm -f "$OUT/login.json"
expect "U3 login with the UI origin" 200 "$(code_of)"
if [[ "$(code_of)" != 200 ]]; then
  # The error code is safe to print (no credentials in it): 401 INVALID_CREDENTIALS = wrong
  # AUTH_EMAIL/AUTH_PASSWORD or a disabled user; 403 CSRF_REJECTED = Origin; 429 = login limit.
  echo "     login error: $(sed -n 's/.*"code":"\([A-Z_]*\)".*/\1/p' "$OUT/last.body")"
  echo "SUMMARY: $((FAILS)) failed (stopping: login failed — check AUTH_EMAIL / AUTH_PASSWORD in THIS shell)"
  exit 1
fi
set_cookie="$(header "$OUT/last.h" set-cookie)"
token="$(printf '%s' "$set_cookie" | sed -n "s/^$COOKIE=\([^;]*\);.*/\1/p")"
[[ -n "$token" ]] || { fail "U3 no $COOKIE cookie in a 200 login"; echo "SUMMARY: $FAILS failed (stopping: no session)"; exit 1; }
pass "U3 $COOKIE issued"
attrs="$(printf '%s' "$set_cookie" | sed "s/^$COOKIE=[^;]*//")" # never print the token
for a in 'Path=/' 'Secure' 'HttpOnly' 'SameSite=Strict'; do
  [[ "$attrs" == *"; $a"* ]] && pass "U3 cookie has $a" || fail "U3 cookie lacks $a ($attrs)"
done
[[ "$attrs" != *[Dd]omain=* ]] && pass "U3 cookie has no Domain (__Host- rule)" || fail "U3 cookie has a Domain ($attrs)"

session="$OUT/session.hdr"
printf 'Cookie: %s=%s\n' "$COOKIE" "$token" > "$session"
chmod 600 "$session"

# --- U4 session through the proxy
req GET /v1/auth/me -H "@$session"
expect "U4 /me with the session" 200 "$(code_of)"
body_has '"user":{' && pass "U4 /me returns the user" || fail "U4 body: $(head -c 120 "$OUT/last.body")"
role="$(sed -n 's/.*"role":"\([a-z]*\)".*/\1/p' "$OUT/last.body")"

# --- U5 CSRF through the proxy
movie="$(node -e 'process.stdout.write(require("node:crypto").randomUUID())')"
patch() { req PATCH "/v1/movies/$movie" -H "@$session" -H 'content-type: application/json' --data '{"status":"draft"}' "$@"; }
patch -H "Origin: $ORIGIN"
if body_has CSRF_REJECTED; then
  fail "U5 UI origin rejected as CSRF — the proxy changed Origin or it is not in AUTH_ALLOWED_ORIGINS"
elif [[ "$role" == admin ]]; then
  expect "U5 admin PATCH with the UI origin passes CSRF (404: random id, nothing written)" 404 "$(code_of)"
else
  expect "U5 viewer PATCH with the UI origin passes CSRF (403 FORBIDDEN: role)" 403 "$(code_of)"
  body_has FORBIDDEN && pass "U5 code FORBIDDEN" || fail "U5 body: $(head -c 120 "$OUT/last.body")"
fi
patch -H "Origin: $FOREIGN_ORIGIN"
expect "U5 PATCH with a foreign Origin" 403 "$(code_of)"
body_has CSRF_REJECTED && pass "U5 code CSRF_REJECTED (foreign)" || fail "U5 body: $(head -c 120 "$OUT/last.body")"
patch
expect "U5 PATCH without Origin" 403 "$(code_of)"
body_has CSRF_REJECTED && pass "U5 code CSRF_REJECTED (missing)" || fail "U5 body: $(head -c 120 "$OUT/last.body")"
req POST /v1/auth/logout -H "@$session" -H "Origin: $FOREIGN_ORIGIN"
expect "U5 logout with a foreign Origin" 403 "$(code_of)"
req GET /v1/auth/me -H "@$session"
body_has '"user":{' && pass "U5 session survived the foreign logout" || fail "U5 session gone after a foreign logout"

# --- U6 logout through the proxy
req POST /v1/auth/logout -H "@$session" -H "Origin: $ORIGIN"
expect "U6 logout with the UI origin" 204 "$(code_of)"
cleared="$(header "$OUT/last.h" set-cookie)"
[[ "$cleared" == "$COOKIE=;"*"Max-Age=0"* ]] && pass "U6 cookie cleared (Max-Age=0)" || fail "U6 cookie not cleared ($cleared)"
req GET /v1/auth/me -H "@$session"
body_has '"user":null' && pass "U6 old token is no session (/me {user:null})" || fail "U6 body: $(head -c 120 "$OUT/last.body")"

echo "SUMMARY: $FAILS failed"
[[ "$FAILS" -eq 0 ]]
