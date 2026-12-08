# Root module for AWS-shaped resources in Moto (P11.4). State lives in MinIO, like envs/kind.
#
#   . infra/local/tofu-env.sh            # MinIO credentials for the BACKEND (AWS_* env vars)
#   tofu -chdir=infra/envs/aws-emulated init
#
# Two different "AWS" endpoints in one root: the S3 backend talks to MinIO (credentials from the
# environment), the aws provider talks to Moto (explicit fake credentials below, so the MinIO
# root credentials are never sent to Moto).
#
# LAB: simplified — Moto does not enforce IAM: the policy below documents least privilege but
# nothing checks it; the role's trust policy shows what IRSA on EKS would look like and is not
# used (ESO authenticates with static fake keys). Moto keeps everything in memory: a Moto
# restart is drift (plan wants to re-create everything).

terraform {
  required_version = ">= 1.10"

  required_providers {
    aws = {
      source  = "hashicorp/aws"
      version = "~> 6.75"
    }
  }

  backend "s3" {
    bucket = "movies-tofu-state"
    key    = "envs/aws-emulated/terraform.tfstate"
    region = "us-east-1"

    endpoints = {
      s3 = "http://127.0.0.1:9000"
    }

    use_path_style              = true
    skip_credentials_validation = true
    skip_requesting_account_id  = true
    skip_metadata_api_check     = true
    skip_region_validation      = true
    use_lockfile                = true
  }
}

variable "moto_endpoint" {
  description = "Moto server as seen from the machine running tofu."
  type        = string
  default     = "http://127.0.0.1:5050"
}

variable "demo_value" {
  description = "Value of the demo secret; change it to watch ESO propagate the update."
  type        = string
  default     = "hello-from-moto-v1"
}

provider "aws" {
  region = "us-east-1"

  # Moto accepts any key pair. LAB: never put real keys in code.
  access_key = "test"
  secret_key = "test"

  endpoints {
    iam            = var.moto_endpoint
    secretsmanager = var.moto_endpoint
    sts            = var.moto_endpoint
  }

  skip_credentials_validation = true
  skip_requesting_account_id  = true
  skip_metadata_api_check     = true
  skip_region_validation      = true
}

# Moto's fixed account (123456789012) via STS GetCallerIdentity.
data "aws_caller_identity" "current" {}

resource "aws_secretsmanager_secret" "eso_demo" {
  name        = "movies/eso-demo"
  description = "P11.4 demo secret synced into the kind cluster by External Secrets Operator."

  # Delete immediately on destroy (AWS default is a 30-day recovery window, during which the
  # name cannot be reused).
  recovery_window_in_days = 0
}

# The value is in the OpenTofu state in plain text (LAB: a demo value, never a real secret;
# production would create the secret here and set its value out of band, or use
# ephemeral/write-only arguments).
resource "aws_secretsmanager_secret_version" "eso_demo" {
  secret_id     = aws_secretsmanager_secret.eso_demo.id
  secret_string = jsonencode({ greeting = var.demo_value })
}

# Least privilege for the ESO controller: read this one secret, nothing else.
data "aws_iam_policy_document" "eso_read" {
  statement {
    sid       = "ReadMoviesEsoDemo"
    actions   = ["secretsmanager:GetSecretValue", "secretsmanager:DescribeSecret"]
    resources = [aws_secretsmanager_secret.eso_demo.arn]
  }
}

resource "aws_iam_policy" "eso_read" {
  name   = "movies-eso-read"
  policy = data.aws_iam_policy_document.eso_read.json
}

# What IRSA would look like on EKS: the role trusts the cluster's OIDC provider, limited to
# the ESO service account. Placeholder provider ID — there is no EKS cluster here.
data "aws_iam_policy_document" "eso_trust" {
  statement {
    actions = ["sts:AssumeRoleWithWebIdentity"]

    principals {
      type        = "Federated"
      identifiers = ["arn:aws:iam::${data.aws_caller_identity.current.account_id}:oidc-provider/oidc.eks.us-east-1.amazonaws.com/id/EXAMPLE"]
    }

    condition {
      test     = "StringEquals"
      variable = "oidc.eks.us-east-1.amazonaws.com/id/EXAMPLE:sub"
      values   = ["system:serviceaccount:external-secrets:external-secrets"]
    }
  }
}

resource "aws_iam_role" "eso" {
  name               = "movies-eso"
  assume_role_policy = data.aws_iam_policy_document.eso_trust.json
}

resource "aws_iam_role_policy_attachment" "eso_read" {
  role       = aws_iam_role.eso.name
  policy_arn = aws_iam_policy.eso_read.arn
}

output "secret_name" {
  value = aws_secretsmanager_secret.eso_demo.name
}

output "eso_role_arn" {
  value = aws_iam_role.eso.arn
}
