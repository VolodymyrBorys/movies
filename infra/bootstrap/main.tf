# P11.1 bootstrap: creates the bucket that holds every other root module's remote state.
#
# This root keeps a LOCAL state (infra/bootstrap/terraform.tfstate, gitignored): it cannot
# store its state in the bucket it creates (chicken-and-egg). Losing that file does not lose
# the bucket, only Tofu's knowledge of it — recover with `tofu import aws_s3_bucket.state <name>`.
#
# Target: the local MinIO from infra/local/compose.yml through the AWS provider (S3 API only).
# Credentials come from the environment: `. infra/local/tofu-env.sh` (MinIO root user).
# LAB: simplified — production would create the bucket in a separate admin account with
# encryption (SSE-KMS), public access block, a bucket policy limited to the CI/admin roles,
# and replication; the root user is used here instead of a least-privilege user.

terraform {
  required_version = ">= 1.10"

  required_providers {
    aws = {
      source  = "hashicorp/aws"
      version = "~> 6.75"
    }
  }
}

variable "s3_endpoint" {
  description = "S3-compatible endpoint (local MinIO)."
  type        = string
  default     = "http://127.0.0.1:9000"
}

variable "state_bucket" {
  description = "Bucket for remote state; must match the backend blocks under infra/envs/."
  type        = string
  default     = "movies-tofu-state"
}

provider "aws" {
  region = "us-east-1"

  endpoints {
    s3 = var.s3_endpoint
  }

  # MinIO is not AWS: no account id, no STS, no instance metadata, path-style URLs.
  s3_use_path_style           = true
  skip_credentials_validation = true
  skip_requesting_account_id  = true
  skip_metadata_api_check     = true
  skip_region_validation      = true
}

resource "aws_s3_bucket" "state" {
  bucket = var.state_bucket

  # Destroying this bucket destroys every environment's state.
  lifecycle {
    prevent_destroy = true
  }
}

# Every state write becomes a new object version: a bad apply or a corrupted push can be
# rolled back by restoring an older version (P11.1 restore drill).
# LAB: simplified — no lifecycle rule: every state write and every lock (`.tflock` PUT + DEL
# marker per operation) keeps a noncurrent version forever. Production would expire
# noncurrent versions after N days (keeping enough history to restore from).
resource "aws_s3_bucket_versioning" "state" {
  bucket = aws_s3_bucket.state.id

  versioning_configuration {
    status = "Enabled"
  }
}

output "state_bucket" {
  value = aws_s3_bucket.state.id
}
