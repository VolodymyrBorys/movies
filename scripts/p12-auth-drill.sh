#!/usr/bin/env bash
# P12.7 drill — live proof of the auth threat model (docs/progress/auth.md, T1–T14) against the
# running API. Run by the owner from the repo root with the API on the host (npm run dev):
#
#   MODE=main  bash scripts/p12-auth-drill.sh 2>&1 | tee docs/perf/runs/p12-7-main.txt
#   MODE=limit bash scripts/p12-auth-drill.sh 2>&1 | tee docs/perf/runs/p12-7-limit.txt
#
# MODE=main needs the API started with a raised login limit, otherwise the timing sample hits
# 429 (default: 10 logins/min per IP):
#   RATE_LIMIT_LOGIN_PER_IP_PER_MIN=1000 RATE_LIMIT_LOGIN_GLOBAL_PER_MIN=1000 npm run dev
# MODE=limit needs the DEFAULT limits (restart without them) and a login bucket that has been
# idle for ≥ 60 s (full).
#
# main (each line PASS/FAIL):
#   T8  fixation: a login presenting an attacker-chosen cookie gets a different token; the
#       attacker's token stays invalid (/me answers user null).
#   T9  CSRF: admin PATCH with a foreign Origin → 403 CSRF_REJECTED, without Origin → 403;
#       login with a foreign Origin → 403.
#   T10 roles: anonymous PATCH → 401, viewer PATCH → 403 FORBIDDEN, admin PATCH → 200.
#   T6/T14 cookie attributes on the real response (__Host-, Secure, HttpOnly, SameSite=Strict).
#   T11 logout → /me user null; `users:disable` → the viewer's live session is gone at once.
#   /me answers 200 for everyone since P13 Q4: `{user:{…}}` → "user", `{user:null}` → "anon".
#   T3  timing: TIMING_N logins each for "known email, wrong password" and "unknown email",
#       interleaved; medians must differ by < TIMING_TOLERANCE_PCT % (one scrypt on both paths).
#   P12.6 metric: auth_logins_total{outcome} deltas = the drill's own logins (no other traffic).
# limit:
#   T1  LIMIT_N wrong-password logins back to back → the first ≤ 10 answer 401, the rest 429
#       with Retry-After; auth_logins_total{failure} grows only by the 401s.
#
# Side effects (main): two users p12-drill-<ts>-{admin,viewer}@drill.local are created with
# random passwords (never printed) in the API's database and DISABLED at the end (there is no
# delete); one PATCH of the first listed movie with its own status (version +1, cache
# invalidation). limit: none besides failed logins.
set -uo pipefail
export LC_ALL=C

BASE_URL="${BASE_URL:-http://127.0.0.1:3000}"
ORIGIN="${ORIGIN:-$(printf '%s' "$BASE_URL" | sed -E 's#^(https?://[^/]+).*#\1#')}"
MODE="${MODE:-main}"
TIMING_N="${TIMING_N:-30}"
TIMING_TOLERANCE_PCT="${TIMING_TOLERANCE_PCT:-10}"
LIMIT_N="${LIMIT_N:-14}"
COOKIE=__Host-sid

for bin in curl node perl npm; do command -v "$bin" >/dev/null || { echo "$bin not found" >&2; exit 1; }; done
[[ -f package.json && -f scripts/users.ts ]] || { echo "run from the repo root" >&2; exit 1; }
curl -fsS -o /dev/null "$BASE_URL/readyz" || { echo "API not ready at $BASE_URL" >&2; exit 1; }

OUT="$(mktemp -d "${TMPDIR:-/tmp}/p12-7.XXXXXX")"
chmod 700 "$OUT"
# Session tokens live in $OUT (header files): removed on every exit, also on errors / Ctrl+C.
trap 'rm -rf "$OUT"' EXIT
FAILS=0
pass() { echo "PASS $*"; }
fail() { echo "FAIL $*"; FAILS=$((FAILS + 1)); }
expect() { # expect <label> <expected> <actual>
  if [[ "$2" == "$3" ]]; then pass "$1 ($3)"; else fail "$1 (expected $2, got $3)"; fi
}

# JSON body from env (node escapes any character); never on argv.
login_body() { node -e 'process.stdout.write(JSON.stringify({email: process.env.L_EMAIL, password: process.env.L_PASSWORD}))'; }

# login <email> <password> [extra curl args] → prints "<code> <seconds>"; headers in $OUT/login.h
login() {
  local email="$1" password="$2"; shift 2
  L_EMAIL="$email" L_PASSWORD="$password" login_body \
    | curl -s -o "$OUT/login.body" -D "$OUT/login.h" -w '%{http_code} %{time_total}' --max-time 20 "$@" \
        -X POST -H 'content-type: application/json' --data-binary @- "$BASE_URL/v1/auth/login"
}
token_from_login() { sed -n "s/^[Ss]et-[Cc]ookie: $COOKIE=\([^;]*\);.*/\1/p" "$OUT/login.h" | tr -d '\r'; }

# Header file per session (token never on argv): hdr <name> <token> → path
hdr() {
  local file="$OUT/$1.hdr"
  printf 'Cookie: %s=%s\nOrigin: %s\n' "$COOKIE" "$2" "$ORIGIN" > "$file"
  chmod 600 "$file"
  printf '%s' "$file"
}
me() { # me <header file> → user | anon | unexpected:<code> (P13 Q4: anonymous = 200 {user:null})
  local out code
  out="$(curl -s -w '\n%{http_code}' -H "@$1" "$BASE_URL/v1/auth/me")"
  code="${out##*$'\n'}"
  case "$code:${out%$'\n'*}" in
    200:*'"user":null'*) echo anon ;;
    200:*'"user":{'*) echo user ;;
    *) echo "unexpected:$code" ;;
  esac
}

metric() { # metric <outcome> → current auth_logins_total value
  curl -s "$BASE_URL/v1/metrics" | perl -ne 'print $1 + 0 if /^auth_logins_total\{[^}]*outcome="'"$1"'"[^}]*\}\s+(\S+)/'
}

median_p90() { # stdin: one number per line → "median p90" (ms)
  sort -g | awk '{ a[NR] = $1 * 1000 } END { m = (NR % 2) ? a[(NR + 1) / 2] : (a[NR / 2] + a[NR / 2 + 1]) / 2; p = a[int(NR * 0.9 + 0.5)]; printf "%.1f %.1f", m, p }'
}

new_password() { node -e 'process.stdout.write(require("node:crypto").randomBytes(18).toString("base64url"))'; }

create_user() { # create_user <email> <role> <password>
  printf '%s' "$3" | npm run -s users:create -- "$1" --role "$2" > "$OUT/cli-$2.log" 2>&1 \
    || { echo "users:create $1 failed:" >&2; tail -3 "$OUT/cli-$2.log" >&2; exit 1; }
}

run_main() {
  local ts admin viewer admin_pw viewer_pw code t token admin_h viewer_h movie status
  ts="$(date +%s)"
  admin="p12-drill-$ts-admin@drill.local"; viewer="p12-drill-$ts-viewer@drill.local"
  admin_pw="$(new_password)"; viewer_pw="$(new_password)"
  create_user "$admin" admin "$admin_pw"
  create_user "$viewer" viewer "$viewer_pw"
  echo "users: $admin, $viewer (random passwords, not printed)"

  local ok0 fail0
  ok0="$(metric success)"; fail0="$(metric failure)"
  local logins_ok=0 logins_fail=0

  # --- T8 fixation
  local planted
  planted="$(node -e 'process.stdout.write(require("node:crypto").randomBytes(32).toString("base64url"))')"
  read -r code t < <(login "$admin" "$admin_pw" -H "Origin: $ORIGIN" -H "Cookie: $COOKIE=$planted")
  logins_ok=$((logins_ok + 1))
  token="$(token_from_login)"
  expect "T8 login with a planted cookie answers 200" 200 "$code"
  if [[ -n "$token" && "$token" != "$planted" ]]; then pass "T8 new token issued (not the planted one)"; else fail "T8 token reuse or missing"; fi
  expect "T8 planted token is not a session (/me)" anon "$(me "$(hdr planted "$planted")")"
  admin_h="$(hdr admin "$token")"
  expect "admin /me" user "$(me "$admin_h")"

  # --- T6/T14 cookie attributes as sent by the real server
  local set_cookie
  set_cookie="$(grep -i "^set-cookie: $COOKIE=" "$OUT/login.h" | tr -d '\r' | sed 's/=[A-Za-z0-9_-]\{43\};/=<token>;/')"
  echo "     $set_cookie"
  for attr in "Path=/" "Secure" "HttpOnly" "SameSite=Strict"; do
    if [[ "$set_cookie" == *"; $attr"* ]]; then pass "T6/T14 cookie has $attr"; else fail "T6/T14 cookie lacks $attr"; fi
  done
  if [[ "$set_cookie" == *Domain=* ]]; then fail "T14 cookie has a Domain"; else pass "T14 cookie has no Domain (__Host-)"; fi

  # --- T10 roles + T9 CSRF on PATCH /v1/movies/:id
  curl -fsS "$BASE_URL/v1/movies?limit=1" -o "$OUT/list.json" || { echo "list GET failed" >&2; exit 1; }
  movie="$(perl -0777 -ne 'print $1 if /"id":"([0-9a-f-]{36})"/' "$OUT/list.json")"
  status="$(perl -0777 -ne 'print $1 if /"status":"([a-z_]+)"/' "$OUT/list.json")"
  [[ -n "$movie" && -n "$status" ]] || { echo "cannot read a movie from the list" >&2; exit 1; }
  patch() { # patch <label> <expected> [curl args] → checks status (+ error code when 4xx)
    local label="$1" expected="$2"; shift 2
    local c
    c="$(curl -s -o "$OUT/patch.body" -w '%{http_code}' -X PATCH -H 'content-type: application/json' \
      -d "{\"status\":\"$status\"}" "$@" "$BASE_URL/v1/movies/$movie")"
    local ecode; ecode="$(perl -0777 -ne 'print $1 if /"code":"([A-Z_]+)"/' "$OUT/patch.body")"
    expect "$label" "$expected" "$c${ecode:+ $ecode}"
  }
  patch "T10 anonymous PATCH" "401 UNAUTHENTICATED" -H "Origin: $ORIGIN"
  read -r code t < <(login "$viewer" "$viewer_pw" -H "Origin: $ORIGIN")
  logins_ok=$((logins_ok + 1))
  viewer_h="$(hdr viewer "$(token_from_login)")"
  patch "T10 viewer PATCH (admin route)" "403 FORBIDDEN" -H "@$viewer_h"
  printf 'Cookie: %s=%s\nOrigin: https://evil.example\n' "$COOKIE" "$token" > "$OUT/evil.hdr"
  patch "T9 admin PATCH with a foreign Origin" "403 CSRF_REJECTED" -H "@$OUT/evil.hdr"
  printf 'Cookie: %s=%s\n' "$COOKIE" "$token" > "$OUT/noorigin.hdr"
  patch "T9 admin PATCH without Origin" "403 CSRF_REJECTED" -H "@$OUT/noorigin.hdr"
  patch "T10 admin PATCH (same status → version +1)" "200" -H "@$admin_h"
  read -r code t < <(login "$admin" "$admin_pw" -H "Origin: https://evil.example")
  expect "T9 login with a foreign Origin" 403 "$code"

  # --- T3 timing: one scrypt on both failure paths
  echo "timing: $TIMING_N × 2 failed logins, interleaved …"
  : > "$OUT/t-known"; : > "$OUT/t-unknown"
  local i
  for ((i = 0; i < TIMING_N; i++)); do
    read -r code t < <(login "$admin" "wrong-$i-password" -H "Origin: $ORIGIN"); echo "$code $t" >> "$OUT/t-known"
    read -r code t < <(login "nobody-$ts-$i@drill.local" "wrong-$i-password" -H "Origin: $ORIGIN"); echo "$code $t" >> "$OUT/t-unknown"
  done
  logins_fail=$((logins_fail + 2 * TIMING_N))
  local non401
  non401="$(cat "$OUT/t-known" "$OUT/t-unknown" | awk '$1 != 401' | wc -l | tr -d ' ')"
  expect "T3 every timing login answered 401 (raise the login limit for MODE=main)" 0 "$non401"
  local km kp um up
  read -r km kp < <(awk '{ print $2 }' "$OUT/t-known" | median_p90)
  read -r um up < <(awk '{ print $2 }' "$OUT/t-unknown" | median_p90)
  echo "     known email, wrong password: median $km ms, p90 $kp ms"
  echo "     unknown email:               median $um ms, p90 $up ms"
  if perl -e 'exit(abs($ARGV[0] - $ARGV[1]) <= $ARGV[2] / 100 * (($ARGV[0] + $ARGV[1]) / 2) ? 0 : 1)' "$km" "$um" "$TIMING_TOLERANCE_PCT"; then
    pass "T3 medians within $TIMING_TOLERANCE_PCT % (no enumeration by timing)"
  else
    fail "T3 medians differ by more than $TIMING_TOLERANCE_PCT %"
  fi

  # --- P12.6 metric deltas (assumes no other login traffic meanwhile)
  expect "P12.6 auth_logins_total{success} delta" "$logins_ok" "$(( $(metric success) - ok0 ))"
  expect "P12.6 auth_logins_total{failure} delta" "$logins_fail" "$(( $(metric failure) - fail0 ))"

  # --- T11 logout and disable
  curl -s -o /dev/null -X POST -H "@$admin_h" "$BASE_URL/v1/auth/logout"
  expect "T11 admin /me after logout" anon "$(me "$admin_h")"
  expect "T11 viewer /me before disable" user "$(me "$viewer_h")"
  npm run -s users:disable -- "$viewer" > "$OUT/cli-disable-viewer.log" 2>&1 || fail "users:disable viewer"
  expect "T11 viewer /me right after users:disable" anon "$(me "$viewer_h")"
  npm run -s users:disable -- "$admin" > "$OUT/cli-disable-admin.log" 2>&1 || fail "users:disable admin"
  read -r code t < <(login "$viewer" "$viewer_pw" -H "Origin: $ORIGIN")
  expect "T11 disabled user cannot log in (same 401 as a wrong password)" 401 "$code"
}

run_limit() {
  local fail0 code t i n401=0 n429=0 other=0 retry_ok=1
  fail0="$(metric failure)"
  for ((i = 0; i < LIMIT_N; i++)); do
    read -r code t < <(login "nobody-limit-$i@drill.local" "wrong-password" -H "Origin: $ORIGIN")
    case "$code" in
      401) n401=$((n401 + 1)) ;;
      429) n429=$((n429 + 1)); grep -qi '^retry-after: [0-9]' "$OUT/login.h" || retry_ok=0 ;;
      *) other=$((other + 1)) ;;
    esac
  done
  echo "     $LIMIT_N logins: 401 × $n401, 429 × $n429, other × $other"
  if (( n401 >= 1 && n401 <= 10 )); then pass "T1 at most the bucket capacity (10) reached the credential check"; else fail "T1 401 count $n401 (bucket not full or limit not default)"; fi
  if (( n429 == LIMIT_N - n401 && other == 0 )); then pass "T1 everything after that is 429"; else fail "T1 unexpected statuses"; fi
  if (( retry_ok == 1 && n429 > 0 )); then pass "T1 every 429 carries Retry-After"; else fail "T1 429 without Retry-After"; fi
  expect "P12.6 auth_logins_total{failure} grew only by the 401s" "$n401" "$(( $(metric failure) - fail0 ))"
}

case "$MODE" in
  main) run_main ;;
  limit) run_limit ;;
  *) echo "MODE must be main or limit" >&2; exit 2 ;;
esac

echo
if (( FAILS == 0 )); then echo "p12-auth-drill MODE=$MODE: all checks passed"; else echo "p12-auth-drill MODE=$MODE: $FAILS check(s) FAILED"; fi
exit $(( FAILS == 0 ? 0 : 1 ))
