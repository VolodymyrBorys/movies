#!/usr/bin/env bash
# Writes TF_ENCRYPTION (OpenTofu state + plan encryption, P11.6) into $GITHUB_ENV for the
# following steps of the job. One script for the plan and the apply job: the key provider and
# method names are stored in the encrypted file's metadata, so both jobs must use the same
# names, or the apply job cannot decrypt the plan.
#
# Input: env PASSPHRASE (repository secret TOFU_PLAN_PASSPHRASE, generated with
# `openssl rand -hex 32`). Hex only, so it can be embedded in an HCL string without escaping.
# GitHub masks the secret value in logs; this script never echoes it.
#
# LAB: simplified — a static passphrase in a CI secret; production would use a KMS key
# provider (aws_kms etc.) with rotation, and the same encryption for the remote state.
set -euo pipefail

if [ -z "${PASSPHRASE:-}" ]; then
  echo "TOFU_PLAN_PASSPHRASE is not set (repository secret)" >&2
  exit 1
fi
if [ "${#PASSPHRASE}" -lt 32 ] || [[ ! "$PASSPHRASE" =~ ^[0-9a-f]+$ ]]; then
  echo "TOFU_PLAN_PASSPHRASE must be lowercase hex, >= 32 chars (openssl rand -hex 32)" >&2
  exit 1
fi

{
  echo 'TF_ENCRYPTION<<EOF_TF_ENCRYPTION'
  cat <<EOF
key_provider "pbkdf2" "ci" {
  passphrase = "${PASSPHRASE}"
}

method "aes_gcm" "ci" {
  keys = key_provider.pbkdf2.ci
}

state {
  method   = method.aes_gcm.ci
  enforced = true
}

plan {
  method   = method.aes_gcm.ci
  enforced = true
}
EOF
  echo 'EOF_TF_ENCRYPTION'
} >> "$GITHUB_ENV"
