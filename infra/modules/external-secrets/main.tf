# Module `external-secrets` — External Secrets Operator (P11.4) via its Helm chart.
#
# Why Helm here and raw manifests for the platform module: the release manifest
# (external-secrets.yaml v2.15.0) installs into namespace `default`, needs the endpoint env var
# patched into the Deployment, and contains the webhook TLS Secret — kubernetes_manifest would
# store that private key in the OpenTofu state. The chart sets namespace and env through values,
# and Helm (not Tofu state) owns the rendered objects; Tofu stores only the release metadata
# and values.
#
# LAB: simplified — chart pinned by version only. Its sha256 (ed94d41c…, checked 2026-12-08 in
# the Helm index and the GitHub release asset) is not enforced: the helm provider verifies
# charts only with a GPG keyring (`verify` + .prov). Production would mirror the chart into an
# OCI registry and pin it by digest, or verify the provenance file.

variable "secretsmanager_endpoint" {
  description = "AWS Secrets Manager endpoint for the controller (Moto in the lab), or null for real AWS."
  type        = string
  default     = null
}

resource "helm_release" "this" {
  name             = "external-secrets"
  repository       = "https://charts.external-secrets.io"
  chart            = "external-secrets"
  version          = "2.15.0"
  namespace        = "external-secrets"
  create_namespace = true

  # Purge a failed install instead of leaving a half-installed release; waits for readiness.
  atomic  = true
  timeout = 300

  values = [yamlencode({
    installCRDs = true
    # Read by the controller for every AWS SecretStore (docs: provider/aws-access.md →
    # Custom Endpoints). STS is not called with static credentials.
    extraEnv = var.secretsmanager_endpoint == null ? [] : [
      { name = "AWS_SECRETSMANAGER_ENDPOINT", value = var.secretsmanager_endpoint },
    ]
  })]
}

output "namespace" {
  value = helm_release.this.namespace
}
