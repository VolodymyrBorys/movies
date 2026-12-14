#!/usr/bin/env bash
# V1.1 — MinIO setup for video playback (phase V, D2 + V1-d): bucket `movies-media`, a read-only user
# for the API, the sample video upload, and a least-privilege check. Idempotent: safe to re-run.
# V2 — plus the writer user for browser uploads (only under uploads/), when MEDIA_WRITER_* are set.
# Run by the owner from the repo root, with MinIO from infra/local/compose.yml running.
#
#   brew install minio/stable/mc        # MinIO client (once)
#   bash scripts/media/make-sample.sh   # creates .cache/media/sample-720p.mp4 (optional: upload is skipped without it)
#   bash scripts/media/setup-minio.sh
#
# Credentials (never printed, never written to ~/.mc):
#   infra/local/.env  MINIO_ROOT_USER / MINIO_ROOT_PASSWORD      — admin, used only by this script
#   .env              MEDIA_ACCESS_KEY_ID / MEDIA_SECRET_ACCESS_KEY — the reader the API signs URLs with
#                     (choose them yourself, e.g. movies-media-reader / `openssl rand -hex 24`)
#   .env              MEDIA_WRITER_ACCESS_KEY_ID / MEDIA_WRITER_SECRET_ACCESS_KEY — V2 uploads (optional;
#                     e.g. movies-media-writer / `openssl rand -hex 24`); skipped when unset
# mc gets them through MC_HOST_<alias> env vars and a throwaway --config-dir.
#
# Why a separate reader: a presigned URL carries exactly the signer's rights. Signing with the root
# key would hand every viewer a URL whose signature is valid for an all-powerful identity (only the
# signed method + key are usable, but a leaked root key in API config would be). The reader can only
# s3:GetObject on movies-media/* — no list, no write, no other bucket. The OpenTofu state bucket is untouched.
#
# LAB: simplified — the upload uses the root user; production would have a separate writer identity
# (V2: presigned upload; V3: worker writes HLS output) and no root credentials on the laptop.
# LAB: simplified — `mc admin user add` receives the reader's secret as an argument (visible in `ps`
# for a moment on this single-user machine); production would create users from a secret manager.
set -euo pipefail
export LC_ALL=C

ENDPOINT="${MINIO_ENDPOINT:-http://127.0.0.1:9000}"
BUCKET="movies-media"
POLICY="movies-media-read"
POLICY_FILE="scripts/media/media-reader-policy.json"
WRITER_POLICY="movies-media-upload"
WRITER_POLICY_FILE="scripts/media/media-writer-policy.json"
SAMPLE=".cache/media/sample-720p.mp4"
OBJECT="samples/sample-720p.mp4"

[[ -f scripts/media/setup-minio.sh ]] || { echo "run from the repo root" >&2; exit 1; }
for bin in mc curl node; do command -v "$bin" >/dev/null || { echo "$bin not found" >&2; exit 1; }; done
for f in infra/local/.env .env "$POLICY_FILE"; do [[ -f "$f" ]] || { echo "missing $f" >&2; exit 1; }; done

# Last KEY=value line of a dotenv file; strips one pair of surrounding quotes.
env_get() {
  sed -n "s/^$2=//p" "$1" | tail -n 1 | sed -e 's/^"\(.*\)"$/\1/' -e "s/^'\(.*\)'\$/\1/"
}
urlenc() { V="$1" node -e 'process.stdout.write(encodeURIComponent(process.env.V))'; }

ROOT_USER="$(env_get infra/local/.env MINIO_ROOT_USER)"
ROOT_PASS="$(env_get infra/local/.env MINIO_ROOT_PASSWORD)"
READER_KEY="$(env_get .env MEDIA_ACCESS_KEY_ID)"
READER_SECRET="$(env_get .env MEDIA_SECRET_ACCESS_KEY)"
[[ -n "$ROOT_USER" && -n "$ROOT_PASS" ]] || { echo "MINIO_ROOT_USER/PASSWORD empty in infra/local/.env" >&2; exit 1; }
[[ -n "$READER_KEY" && -n "$READER_SECRET" ]] || { echo "set MEDIA_ACCESS_KEY_ID and MEDIA_SECRET_ACCESS_KEY in .env" >&2; exit 1; }
[[ "$READER_KEY" =~ ^[A-Za-z0-9._-]{3,64}$ ]] || { echo "MEDIA_ACCESS_KEY_ID: 3-64 chars of [A-Za-z0-9._-]" >&2; exit 1; }
(( ${#READER_SECRET} >= 16 )) || { echo "MEDIA_SECRET_ACCESS_KEY: at least 16 characters" >&2; exit 1; }
[[ "$READER_KEY" != "$ROOT_USER" ]] || { echo "the reader must not be the root user" >&2; exit 1; }
WRITER_KEY="$(env_get .env MEDIA_WRITER_ACCESS_KEY_ID)"
WRITER_SECRET="$(env_get .env MEDIA_WRITER_SECRET_ACCESS_KEY)"
if [[ -n "$WRITER_KEY" ]]; then
  [[ "$WRITER_KEY" =~ ^[A-Za-z0-9._-]{3,64}$ ]] || { echo "MEDIA_WRITER_ACCESS_KEY_ID: 3-64 chars of [A-Za-z0-9._-]" >&2; exit 1; }
  (( ${#WRITER_SECRET} >= 16 )) || { echo "MEDIA_WRITER_SECRET_ACCESS_KEY: at least 16 characters" >&2; exit 1; }
  [[ "$WRITER_KEY" != "$ROOT_USER" && "$WRITER_KEY" != "$READER_KEY" ]] || { echo "the writer must be its own user" >&2; exit 1; }
fi

code="$(curl -s -m 3 -o /dev/null -w '%{http_code}' "$ENDPOINT/minio/health/live" || true)"
[[ "$code" == "200" ]] || { echo "MinIO not live at $ENDPOINT (HTTP $code); start infra/local/compose.yml" >&2; exit 1; }

CFG="$(mktemp -d)"
trap 'rm -rf "$CFG"' EXIT
scheme="${ENDPOINT%%://*}"; hostport="${ENDPOINT#*://}"
export MC_HOST_mroot="$scheme://$(urlenc "$ROOT_USER"):$(urlenc "$ROOT_PASS")@$hostport"
export MC_HOST_mreader="$scheme://$(urlenc "$READER_KEY"):$(urlenc "$READER_SECRET")@$hostport"
if [[ -n "$WRITER_KEY" ]]; then
  export MC_HOST_mwriter="$scheme://$(urlenc "$WRITER_KEY"):$(urlenc "$WRITER_SECRET")@$hostport"
fi
mcx() { mc --config-dir "$CFG" --quiet "$@"; }

echo "== bucket $BUCKET (private)"
mcx mb --ignore-existing "mroot/$BUCKET" >/dev/null
mcx anonymous set none "mroot/$BUCKET" >/dev/null

echo "== policy $POLICY + user $READER_KEY"
mcx admin policy create mroot "$POLICY" "$POLICY_FILE" >/dev/null   # upsert on the server
mcx admin user add mroot "$READER_KEY" "$READER_SECRET" >/dev/null    # upsert: also rotates the secret
if ! out="$(mcx admin policy attach mroot "$POLICY" --user "$READER_KEY" 2>&1)"; then
  grep -qi 'already' <<<"$out" || { echo "$out" >&2; exit 1; }
fi

if [[ -n "$WRITER_KEY" ]]; then
  echo "== policy $WRITER_POLICY + user $WRITER_KEY (V2 uploads)"
  mcx admin policy create mroot "$WRITER_POLICY" "$WRITER_POLICY_FILE" >/dev/null
  mcx admin user add mroot "$WRITER_KEY" "$WRITER_SECRET" >/dev/null
  if ! out="$(mcx admin policy attach mroot "$WRITER_POLICY" --user "$WRITER_KEY" 2>&1)"; then
    grep -qi 'already' <<<"$out" || { echo "$out" >&2; exit 1; }
  fi
  # Incomplete multipart uploads are removed by MinIO itself after this (V2 relies on it; the
  # worker only marks rows aborted after 24 h). Printed, not changed.
  echo "  MinIO stale-upload settings: $(mcx admin config get mroot api 2>/dev/null | grep -oE 'stale_uploads_[a-z_]+=[^ ]+' | tr '\n' ' ' || echo 'not readable')"
else
  echo "== MEDIA_WRITER_* not set in .env — writer (V2 uploads) skipped"
fi

if [[ -f "$SAMPLE" ]]; then
  echo "== upload $SAMPLE → $BUCKET/$OBJECT"
  mcx cp --attr "Content-Type=video/mp4" "$SAMPLE" "mroot/$BUCKET/$OBJECT" >/dev/null
else
  echo "== $SAMPLE missing — upload skipped (run scripts/media/make-sample.sh, then re-run)"
fi

echo "== least privilege (as $READER_KEY)"
fail=0
expect() { # expect allow|deny <label> <cmd...>
  local want="$1" label="$2"; shift 2
  if "$@" >/dev/null 2>&1; then got=allow; else got=deny; fi
  if [[ "$got" == "$want" ]]; then echo "  PASS $label: $got"; else echo "  FAIL $label: $got (want $want)"; fail=1; fi
}
if [[ -f "$SAMPLE" ]]; then
  expect allow "GET object"      bash -c 'mc --config-dir "$1" --quiet cat "$2" | head -c 1024 >/dev/null' _ "$CFG" "mreader/$BUCKET/$OBJECT"

  # What the browser will do in V1: a URL presigned with the reader's key (computed locally by mc),
  # fetched with a Range header → 206. The URL is a bearer credential for 2 min: never printed.
  url="$(mcx share download --json --expire 2m "mreader/$BUCKET/$OBJECT" |
    node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>process.stdout.write(JSON.parse(s).share??""))')"
  if [[ -z "$url" ]]; then
    echo "  FAIL presigned URL: mc share download returned nothing"; fail=1
  else
    got="$(curl -s -m 5 -r 0-1023 -o /dev/null -D - "$url" | tr -d '\r' |
      awk 'NR==1{c=$2} tolower($1)=="content-range:"{r=$2" "$3} END{print c" "r}')"
    [[ "$got" == "206 bytes 0-1023/"* ]] && echo "  PASS presigned GET + Range: $got" || { echo "  FAIL presigned GET + Range: $got (want 206 bytes 0-1023/…)"; fail=1; }
    # Change one character of the signature: MinIO must reject it.
    bad="${url%?}$([[ "${url: -1}" == "0" ]] && echo 1 || echo 0)"
    code="$(curl -s -m 5 -r 0-1023 -o /dev/null -w '%{http_code}' "$bad")"
    [[ "$code" == "403" ]] && echo "  PASS tampered signature: 403" || { echo "  FAIL tampered signature: $code (want 403)"; fail=1; }
  fi
  # Not checked: `mc stat` as the reader is denied (2026-12-14) although GET works — mc makes calls
  # beyond HeadObject; cause not traced. The presigned Range GET above is the path V1 uses.
fi
expect deny  "list bucket"       mcx ls "mreader/$BUCKET/"
expect deny  "list all buckets"  mcx ls mreader/
expect deny  "put object"        bash -c 'echo probe | mc --config-dir "$1" --quiet pipe "$2"' _ "$CFG" "mreader/$BUCKET/probe.txt"
# Only against an existing object: a missing key would fail for the wrong reason.
[[ -f "$SAMPLE" ]] && expect deny "delete object" mcx rm "mreader/$BUCKET/$OBJECT"

if [[ -f "$SAMPLE" ]]; then
  ctype="$(mcx stat --json "mroot/$BUCKET/$OBJECT" | grep -o '"Content-Type":"[^"]*"' | head -1 || true)"
  echo "== object: $ctype, $(mcx stat --json "mroot/$BUCKET/$OBJECT" | grep -o '"size":[0-9]*' | head -1)"
fi
if [[ -n "$WRITER_KEY" ]]; then
  echo "== least privilege (as $WRITER_KEY)"
  PROBE="uploads/setup-probe/probe.txt"
  expect allow "put under uploads/"   bash -c 'echo probe | mc --config-dir "$1" --quiet pipe "$2"' _ "$CFG" "mwriter/$BUCKET/$PROBE"
  expect allow "read under uploads/"  bash -c 'mc --config-dir "$1" --quiet cat "$2" >/dev/null' _ "$CFG" "mwriter/$BUCKET/$PROBE"
  expect deny  "put outside uploads/" bash -c 'echo probe | mc --config-dir "$1" --quiet pipe "$2"' _ "$CFG" "mwriter/$BUCKET/samples/probe.txt"
  expect deny  "read the sample"      bash -c 'mc --config-dir "$1" --quiet cat "$2" >/dev/null' _ "$CFG" "mwriter/$BUCKET/$OBJECT"
  expect deny  "list bucket"          mcx ls "mwriter/$BUCKET/"
  expect deny  "delete under uploads/" mcx rm "mwriter/$BUCKET/$PROBE"
  mcx rm "mroot/$BUCKET/$PROBE" >/dev/null 2>&1 || true
fi
exit "$fail"
