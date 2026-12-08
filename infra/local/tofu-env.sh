# Source from the repo root (do not execute):  . infra/local/tofu-env.sh
# Exports the MinIO root credentials as AWS_* for the OpenTofu S3 backend (infra/envs/*)
# and the aws provider of infra/bootstrap. Prints nothing.
# LAB: simplified — MinIO root user; production would use a role limited to the state bucket.

if [ ! -r infra/local/.env ]; then
  echo "tofu-env: infra/local/.env not found (run from the repo root)" >&2
  return 1 2>/dev/null || exit 1
fi

set -a
. infra/local/.env
set +a

export AWS_ACCESS_KEY_ID="$MINIO_ROOT_USER"
export AWS_SECRET_ACCESS_KEY="$MINIO_ROOT_PASSWORD"
