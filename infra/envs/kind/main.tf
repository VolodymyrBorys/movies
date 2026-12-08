# Root module for the local kind cluster (P11). State lives in MinIO (bucket from infra/bootstrap).
#
#   . infra/local/tofu-env.sh            # from the repo root, in every shell that runs tofu
#   tofu -chdir=infra/envs/kind init
#
# Backend blocks cannot use variables: endpoint, bucket and key are literals.

terraform {
  required_version = ">= 1.10"

  backend "s3" {
    bucket = "movies-tofu-state"
    key    = "envs/kind/terraform.tfstate"
    region = "us-east-1"

    endpoints = {
      s3 = "http://127.0.0.1:9000"
    }

    use_path_style              = true
    skip_credentials_validation = true
    skip_requesting_account_id  = true
    skip_metadata_api_check     = true
    skip_region_validation      = true

    # Lock = object `<key>.tflock` created with a conditional write (If-None-Match).
    # If the store ignored that header, two writers would both "get" the lock —
    # the P11.1 lock drill proves MinIO honours it.
    use_lockfile = true
  }
}

# P11.1 drill target: a built-in resource with no external effect, so the lock and
# state-restore drills change only the state. Removed when P11.2 adds the platform.
variable "drill_marker" {
  description = "Any value; changing it produces a one-resource plan."
  type        = string
  default     = "v1"
}

resource "terraform_data" "drill" {
  input = var.drill_marker
}

output "drill_marker" {
  value = terraform_data.drill.output
}
