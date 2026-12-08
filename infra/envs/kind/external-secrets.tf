# External Secrets Operator (P11.4). Its controller reads Secrets Manager from Moto on the
# host: pods reach the host through host.docker.internal (Docker Desktop), Moto is published
# on host port 5050 (infra/local/compose.yml).
# The SecretStore / ExternalSecret live in deploy/k8s/external-secrets-demo (kubectl): a
# kubernetes_manifest of a custom resource needs its CRD to exist at plan time, so CRDs and
# CRs cannot be created in the same apply.
module "external_secrets" {
  source = "../../modules/external-secrets"

  secretsmanager_endpoint = "http://host.docker.internal:5050"
}
