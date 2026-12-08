# kubernetes_manifest import IDs per resource, keyed like the for_each keys. Consumed by the
# caller's `import` blocks (import blocks are allowed only in the root module).
output "import_ids" {
  description = "foundation / workload: map of instance key => kubernetes_manifest import ID."
  value = {
    foundation = { for k in keys(local.foundation_objects) : k => local.platform_import_ids[k] }
    workload   = { for k in keys(local.workload_objects) : k => local.platform_import_ids[k] }
  }
}
