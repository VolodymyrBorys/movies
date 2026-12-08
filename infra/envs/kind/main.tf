# Root module for the local kind cluster (P11). State lives in MinIO (bucket from infra/bootstrap).
#
#   . infra/local/tofu-env.sh            # from the repo root, in every shell that runs tofu
#   tofu -chdir=infra/envs/kind init
#
# Backend blocks cannot use variables: endpoint, bucket and key are literals.
# `plan` needs the kind cluster: the kubernetes provider reads live objects to diff them.

terraform {
  required_version = ">= 1.10"

  required_providers {
    # Configured here, inherited by modules (http is used only inside modules/platform).
    kubernetes = {
      source  = "hashicorp/kubernetes"
      version = "~> 3.6"
    }
    helm = {
      source  = "hashicorp/helm"
      version = "~> 3.3"
    }
  }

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
    # P11.1 lock drill: a second writer gets 412 PreconditionFailed from MinIO.
    use_lockfile = true
  }
}

variable "kubeconfig_path" {
  description = "Kubeconfig with the kind cluster's context."
  type        = string
  default     = "~/.kube/config"
}

variable "kube_context" {
  description = "Must be the kind cluster: the same guard as install.sh / deploy.sh."
  type        = string
  default     = "kind-movies"
}

provider "kubernetes" {
  config_path    = pathexpand(var.kubeconfig_path)
  config_context = var.kube_context
}

# helm provider 3.x: `kubernetes` is an object attribute (a block in 2.x).
provider "helm" {
  kubernetes = {
    config_path    = pathexpand(var.kubeconfig_path)
    config_context = var.kube_context
  }
}
