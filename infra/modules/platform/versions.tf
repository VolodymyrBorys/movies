# A module declares which providers it needs (source + version range) but does not configure
# them: the root module's provider "kubernetes" (kubeconfig, context) is inherited.
terraform {
  required_version = ">= 1.10"

  required_providers {
    kubernetes = {
      source  = "hashicorp/kubernetes"
      version = "~> 3.6"
    }
    http = {
      source  = "hashicorp/http"
      version = "~> 3.6"
    }
  }
}
