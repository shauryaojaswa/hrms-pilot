# --------------------------------------------------------------------------- 
# GitHub Actions OIDC deployment role (no long-lived AWS keys).
# --------------------------------------------------------------------------- 

variable "github_org" {
  description = "GitHub organization or user that owns the repository (for OIDC trust)."
  type        = string
  default     = ""
}

variable "github_repo" {
  description = "GitHub repository name (for OIDC trust)."
  type        = string
  default     = ""
}

data "aws_iam_openid_connect_provider" "github" {
  count = (var.github_org != "" && var.github_repo != "") ? 1 : 0
  url   = "https://token.actions.githubusercontent.com"
}

# Create the OIDC provider only when not already present in the account.
resource "aws_iam_openid_connect_provider" "github" {
  count = (var.github_org != "" && var.github_repo != "") ? 1 : 0
  url   = "https://token.actions.githubusercontent.com"

  client_id_list = ["sts:AmazonWebServices.com"]

  thumbprint_list = ["6938fd4d98bab03faadb97b34396831e3780aea1"]
}

locals {
  github_oidc_provider_arn = (var.github_org != "" && var.github_repo != "") ? (
    length(aws_iam_openid_connect_provider.github) > 0
    ? aws_iam_openid_connect_provider.github[0].arn
    : data.aws_iam_openid_connect_provider.github[0].arn
  ) : ""
}

resource "aws_iam_role" "github_deploy" {
  count = (var.github_org != "" && var.github_repo != "") ? 1 : 0
  name  = "${local.name_prefix}-github-deploy"

  assume_role_policy = jsonencode({
    Version = "2012-10-17"
    Statement = [
      {
        Effect = "Allow"
        Principal = {
          Federated = local.github_oidc_provider_arn
        }
        Action = "sts:AssumeRoleWithWebIdentity"
        Condition = {
          StringEquals = {
            "token.actions.githubusercontent.com:aud" = "sts:AmazonWebServices.com"
          }
          StringLike = {
            "token.actions.githubusercontent.com:sub" = "repo:${var.github_org}/${var.github_repo}:*"
          }
        }
      }
    ]
  })
}
resource "aws_iam_role_policy" "github_deploy_ecr" {
  count = (var.github_org != "" && var.github_repo != "") ? 1 : 0
  name  = "${local.name_prefix}-github-deploy-ecr"
  role  = aws_iam_role.github_deploy[0].id

  policy = jsonencode({
    Version = "2012-10-17"
    Statement = [
      {
        Effect   = "Allow"
        Action   = "ecr:GetAuthorizationToken"
        Resource = "*"
      },
      {
        Effect = "Allow"
        Action = [
          "ecr:BatchCheckLayerAvailability",
          "ecr:GetDownloadUrlForLayer",
          "ecr:BatchGetImage",
          "ecr:PutImage",
          "ecr:InitiateLayerUpload",
          "ecr:UploadLayerPart",
          "ecr:CompleteLayerUpload"
        ]
        Resource = [
          aws_ecr_repository.api.arn,
          aws_ecr_repository.web.arn
        ]
      }
    ]
  })
}
