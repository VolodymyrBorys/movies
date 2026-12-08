# Module `platform` — cluster platform (Envoy Gateway + cert-manager). P11.2, moved into a
# module in P11.3 (callers: infra/envs/kind).
#
# Same pinned release manifests and sha256 as deploy/k8s/platform/install.sh, which installed
# them with `kubectl apply --server-side --field-manager=movies-platform-install`. The objects
# were brought into state by `import` (owner decision D1 = a), not re-created.
#
# Interface: no input variables — versions, hashes and normalizations are coupled (a new
# version may need new normalizations), so they change together here. The caller configures
# the kubernetes provider (inherited) and owns the `import` blocks (allowed only in a root
# module), fed by output `import_ids`.
#
# How it works:
# - data "http" downloads each manifest during plan; a postcondition stops the run if the bytes
#   don't match the pin (a moved tag or a tampered download never reaches the cluster).
# - Each multi-document YAML is split on `---` lines; comment-only documents are skipped by a
#   regex (not try(): a real parse error must fail loudly, not drop an object silently).
# - One kubernetes_manifest instance per object, keyed "<component>/<kind>/<namespace>/<name>".
#   kubernetes_manifest uses server-side apply; the field manager keeps the install.sh name, so
#   ownership of every field moves to Tofu without SSA conflicts. Fields set by other managers
#   (webhook caBundle from cainjector / certgen, defaults from the API server) stay theirs and
#   produce no diff.
#
# Not managed here (LAB: simplified):
# - Job eg-gateway-helm-certgen: one-shot (generates the controller's certificates at install)
#   with ttlSecondsAfterFinished 30 — it is gone from the cluster, so there is nothing to import,
#   and re-running it on every apply is unwanted. A fresh cluster still needs install.sh once.
#   Production would install with the Helm chart (hooks run certgen) or a CD tool.
# - State size: every CRD schema is stored (manifest + live object) — several MB in MinIO.

locals {
  # Upgrade = new version + hash here (and in install.sh while it still exists).
  platform_sources = {
    eg = {
      url    = "https://github.com/envoyproxy/gateway/releases/download/v1.9.4/install.yaml"
      sha256 = "0581247f7c182db57365b1585f84f4b370c06db0088cf612e41e96788452051d"
    }
    cm = {
      url    = "https://github.com/cert-manager/cert-manager/releases/download/v1.21.3/cert-manager.yaml"
      sha256 = "c04a51295adda2b1a775146751f973e787190778c7f35180861d9678876e5c74"
    }
  }

  # Kinds whose deletion destroys data or every dependent object (a CRD takes all its
  # Gateways / HTTPRoutes / Certificates with it; a Namespace takes its Secrets).
  foundation_kinds = ["Namespace", "CustomResourceDefinition"]

  # Kinds deliberately left to install.sh (see the header).
  unmanaged_kinds = ["Job"]

  platform_documents = {
    for component, src in data.http.platform :
    component => [
      for doc in split("\n---\n", "\n${src.response_body}\n") : yamldecode(doc)
      if length(regexall("(?m)^[^#\\s]", doc)) > 0
    ]
  }

  # `creationTimestamp: null` (one Envoy Gateway ClusterRole) is a server-owned field;
  # leaving it in the manifest would make the provider try to manage it.
  platform_objects_raw = merge([
    for component, objects in local.platform_documents : {
      for o in objects :
      "${component}/${o.kind}/${try(o.metadata.namespace, "_")}/${o.metadata.name}" => merge(o, {
        metadata = { for k, v in o.metadata : k => v if k != "creationTimestamp" }
      })
      if !contains(local.unmanaged_kinds, o.kind)
    }
  ]...)

  # Upstream spellings the API server stores in canonical form. Left as is, they are a diff on
  # every plan, and kubernetes_manifest fails the apply with "Provider produced inconsistent
  # result" (planned "1024Mi", server returns "1Gi"). Found in the first import plan (P11.2).
  # Literal JSON fragments of jsonencode(object). Each must occur exactly once (precondition on
  # kubernetes_manifest.workload): an upgrade that changes the YAML fails loudly instead of
  # silently dropping the fix — then re-check the first plan of the new version.
  eg_deployment_key  = "eg/Deployment/envoy-gateway-system/envoy-gateway"
  eg_deployment_json = jsonencode(local.platform_objects_raw[local.eg_deployment_key])
  eg_deployment_rules = [
    { from = "\"memory\":\"1024Mi\"", to = "\"memory\":\"1Gi\"" }, # limits: same quantity
    { from = "\"imagePullSecrets\":[],", to = "" },                # empty list → field absent
  ]

  platform_objects = merge(local.platform_objects_raw, {
    (local.eg_deployment_key) = jsondecode(replace(
      replace(local.eg_deployment_json, local.eg_deployment_rules[0].from, local.eg_deployment_rules[0].to),
      local.eg_deployment_rules[1].from, local.eg_deployment_rules[1].to
    ))
  })

  foundation_objects = { for k, o in local.platform_objects : k => o if contains(local.foundation_kinds, o.kind) }
  workload_objects   = { for k, o in local.platform_objects : k => o if !contains(local.foundation_kinds, o.kind) }

  # kubernetes_manifest import ID: "apiVersion=…,kind=…[,namespace=…],name=…".
  platform_import_ids = {
    for k, o in local.platform_objects :
    k => join(",", compact([
      "apiVersion=${o.apiVersion}",
      "kind=${o.kind}",
      can(o.metadata.namespace) ? "namespace=${o.metadata.namespace}" : "",
      "name=${o.metadata.name}",
    ]))
  }
}

data "http" "platform" {
  for_each = local.platform_sources

  url = each.value.url

  lifecycle {
    postcondition {
      condition     = self.status_code == 200
      error_message = "Download of ${each.value.url} returned HTTP ${self.status_code}."
    }
    postcondition {
      condition     = sha256(self.response_body) == each.value.sha256
      error_message = "sha256 of ${each.value.url} does not match the pin: refusing to use it."
    }
  }
}

resource "kubernetes_manifest" "foundation" {
  for_each = local.foundation_objects

  manifest = each.value

  field_manager {
    name            = "movies-platform-install"
    force_conflicts = false
  }

  # A plan that would delete a CRD or a Namespace fails instead (also on an upgrade that drops
  # one: remove it deliberately, with this guard lifted, after checking what depends on it).
  lifecycle {
    prevent_destroy = true
  }
}

resource "kubernetes_manifest" "workload" {
  for_each = local.workload_objects

  manifest = each.value

  field_manager {
    name            = "movies-platform-install"
    force_conflicts = false
  }

  # On a fresh install the namespaces and CRDs must exist first.
  depends_on = [kubernetes_manifest.foundation]

  lifecycle {
    precondition {
      # split() on a literal: N occurrences → N + 1 parts.
      condition     = alltrue([for r in local.eg_deployment_rules : length(split(r.from, local.eg_deployment_json)) == 2])
      error_message = "A normalization fragment for ${local.eg_deployment_key} no longer occurs exactly once: the upstream YAML changed; review local.eg_deployment_rules."
    }
  }
}
