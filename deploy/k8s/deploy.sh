#!/usr/bin/env bash
# P9.4 — deploy Movies to the kind cluster: migrations first, then the app.
#
#   deploy/k8s/deploy.sh                         # from the repo root (any cwd works)
#   npm run k8s:validate                         # offline: render both overlays + kubeconform
#
# Order and why:
#   1. delete the previous migration Job — its pod template is immutable, so a new image tag or
#      ConfigMap hash cannot be applied over it;
#   2. apply deploy/k8s/migrate (namespace, external Services, ConfigMap, Job);
#   3. wait until the Job is Complete — or stop on Failed / timeout: the app is NOT rolled out
#      on a failed migration, the old pods keep serving the old schema;
#   4. apply deploy/k8s/app and wait for the rollouts (api, worker, web — P13.8 UI).
# Images (kind, no registry; imagePullPolicy Never):
#   docker build -t movies . && kind load docker-image movies --name movies
#   docker build -t movies-web web && kind load docker-image movies-web --name movies   # P13.8
# Migrations run while the old pods serve traffic → expand/contract only (migrate/job.yaml).
#
# One-time setup — Secret `movies-secrets` is NOT in git; create it in the cluster:
#   kubectl create namespace movies
#   kubectl -n movies create secret generic movies-secrets \
#     --from-literal=PG_PRIMARY_USER=... \
#     --from-literal=PG_PRIMARY_PASSWORD=... \
#     --from-literal=RABBITMQ_URL='amqp://USER:PASSWORD@rabbitmq:5672/'
#   (add REDIS_PASSWORD / QDRANT_API_KEY only if the host services use them)
# A changed Secret does not restart pods (no hash suffix): `kubectl -n movies rollout restart deploy`.
#
# LAB: simplified — production would run this from CD (P11: Argo CD sync waves / a pipeline
# step), pull the image from a registry by digest, and keep the migration log as a deploy artifact.
set -euo pipefail

K8S_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
NS=movies
JOB=movies-migrate
# Guard against applying to whatever cluster the current context points at.
EXPECTED_CONTEXT="${KUBE_CONTEXT:-kind-movies}"
# Slightly above the Job's activeDeadlineSeconds (300), which fails the Job by itself.
MIGRATE_TIMEOUT_SECONDS="${MIGRATE_TIMEOUT_SECONDS:-330}"
ROLLOUT_TIMEOUT="${ROLLOUT_TIMEOUT:-180s}"

context="$(kubectl config current-context)"
if [[ "$context" != "$EXPECTED_CONTEXT" ]]; then
  echo "refusing to deploy: current context is '$context', expected '$EXPECTED_CONTEXT' (set KUBE_CONTEXT to override)" >&2
  exit 2
fi

if ! kubectl -n "$NS" get secret movies-secrets >/dev/null 2>&1; then
  echo "Secret $NS/movies-secrets not found — create it first (see the header of this script)" >&2
  exit 2
fi

# Shape check of the Secret before anything runs (P10.0: a placeholder `<real>` failed three
# migration pods; a stray prefix `aaaa` crash-looped the worker). Values are decoded into
# variables only — never printed; messages name the key, not the value.
# LAB: simplified — production would source the Secret from a manager (External Secrets / SOPS)
# with its own validation instead of hand-typed values.
secret_errors=()
has_pg_user=false
has_pg_password=false
while IFS='=' read -r key encoded; do
  [[ -z "$key" ]] && continue
  value="$(printf '%s' "$encoded" | base64 --decode)"
  case "$key" in
    PG_PRIMARY_USER) has_pg_user=true ;;
    PG_PRIMARY_PASSWORD) has_pg_password=true ;;
  esac
  if [[ -z "$value" ]]; then
    secret_errors+=("$key is empty")
  elif [[ "$value" =~ ^\<.*\>$ || "$value" == "..." ]]; then
    secret_errors+=("$key looks like a placeholder")
  elif [[ "$value" =~ [[:space:]] ]]; then
    secret_errors+=("$key contains whitespace (pasted newline or quotes?)")
  fi
  if [[ "$key" == "RABBITMQ_URL" && ! "$value" =~ ^amqps?:// ]]; then
    secret_errors+=("RABBITMQ_URL must start with amqp:// or amqps://")
  fi
done < <(kubectl -n "$NS" get secret movies-secrets \
  -o go-template='{{range $k, $v := .data}}{{$k}}={{$v}}{{"\n"}}{{end}}')
unset value encoded
$has_pg_user || secret_errors+=("PG_PRIMARY_USER is missing")
$has_pg_password || secret_errors+=("PG_PRIMARY_PASSWORD is missing")
if (( ${#secret_errors[@]} > 0 )); then
  echo "Secret $NS/movies-secrets is invalid — nothing deployed:" >&2
  printf '  - %s\n' "${secret_errors[@]}" >&2
  exit 2
fi

echo "==> 1/4 delete previous Job $JOB (if any)"
# foreground: return only after its pods are gone, so the new Job's pods are the only ones.
kubectl -n "$NS" delete job "$JOB" --ignore-not-found --cascade=foreground --wait

echo "==> 2/4 apply migrate overlay"
kubectl apply -k "$K8S_DIR/migrate"

echo "==> 3/4 wait for Job $JOB (timeout ${MIGRATE_TIMEOUT_SECONDS}s)"
# Not `kubectl wait --for=condition=complete`: on a failed Job it would block until the timeout.
# Poll both terminal conditions instead.
deadline=$((SECONDS + MIGRATE_TIMEOUT_SECONDS))
while :; do
  conditions="$(kubectl -n "$NS" get job "$JOB" \
    -o jsonpath='{range .status.conditions[?(@.status=="True")]}{.type}{" "}{end}')"
  if [[ " $conditions " == *" Complete "* ]]; then
    echo "Job $JOB complete"
    break
  fi
  if [[ " $conditions " == *" Failed "* ]] || (( SECONDS >= deadline )); then
    echo "Job $JOB did not complete (conditions: '${conditions:-none}') — app NOT rolled out" >&2
    kubectl -n "$NS" describe job "$JOB" | tail -n 15 >&2 || true
    # Logs of every attempt (restartPolicy Never keeps the failed pods).
    kubectl -n "$NS" logs -l "job-name=$JOB" --prefix --tail=50 >&2 || true
    exit 1
  fi
  sleep 2
done
# All attempts: a Complete Job may have failed pods before the successful one (backoffLimit).
kubectl -n "$NS" logs -l "job-name=$JOB" --prefix --tail=20

echo "==> 4/4 apply app overlay and wait for rollouts"
kubectl apply -k "$K8S_DIR/app"
kubectl -n "$NS" rollout status deploy/movies-api --timeout="$ROLLOUT_TIMEOUT"
kubectl -n "$NS" rollout status deploy/movies-worker --timeout="$ROLLOUT_TIMEOUT"
kubectl -n "$NS" rollout status deploy/movies-web --timeout="$ROLLOUT_TIMEOUT"
echo "deployed"
