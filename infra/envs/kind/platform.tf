# Cluster platform (Envoy Gateway + cert-manager): module infra/modules/platform.
module "platform" {
  source = "../../modules/platform"
}

# Import blocks must live in the root module. After the first import (P11.2) they are no-ops
# for objects already in state; they matter on a FRESH cluster: install.sh creates the objects,
# then `tofu apply` adopts them instead of failing on "already exists".
import {
  for_each = module.platform.import_ids.foundation
  to       = module.platform.kubernetes_manifest.foundation[each.key]
  id       = each.value
}

import {
  for_each = module.platform.import_ids.workload
  to       = module.platform.kubernetes_manifest.workload[each.key]
  id       = each.value
}

# P11.3: the resources moved from the root into the module. Without these blocks Tofu would
# read the new addresses as "create 87" + "destroy 87" (and prevent_destroy on the CRDs and
# Namespaces would fail that plan). A whole resource moves with all its instances.
# Keep the blocks until every state that had the old addresses has been applied once
# (here: one state, so they can be removed after the P11.3 apply; kept as documentation).
moved {
  from = kubernetes_manifest.foundation
  to   = module.platform.kubernetes_manifest.foundation
}

moved {
  from = kubernetes_manifest.workload
  to   = module.platform.kubernetes_manifest.workload
}
