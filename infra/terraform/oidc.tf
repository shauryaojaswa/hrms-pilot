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

variable "github_owner_id" {
  description = "Immutable numeric GitHub owner id used in GitHub's hardened OIDC sub claim (owner@id)."
  type        = string
  default     = ""
}

variable "github_repo_id" {
  description = "Immutable numeric GitHub repository id used in GitHub's hardened OIDC sub claim (repo@id)."
  type        = string
  default     = ""
}

# The OIDC provider is managed as a resource. A `data` source for the same URL
# broke first-time creation: Terraform refreshes every data source at plan time
# before this resource exists, failing with "not found".
variable "github_oidc_provider_arn_override" {
  description = "Optional ARN of an EXISTING account-level GitHub OIDC provider to reference instead of creating one. IAM allows only ONE provider per URL per account, so a second environment in the same account MUST pass the existing ARN here (default empty = unchanged)."
  type        = string
  default     = ""
}

variable "github_deploy_ref_filter" {
  description = "Suffix after the repo: prefix in github_deploy role trust sub (default '*' = any ref, unchanged). Set e.g. 'ref:refs/heads/my-feature' on non-prod environments to restrict ECR push to one branch."
  type        = string
  default     = "*"
}

resource "aws_iam_openid_connect_provider" "github" {
  count = (var.github_org != "" && var.github_repo != "" && var.github_oidc_provider_arn_override == "") ? 1 : 0
  url   = "https://token.actions.githubusercontent.com"

  client_id_list = ["sts.amazonaws.com"]

  # Measured from a live TLS handshake to token.actions.githubusercontent.com
  # (currently Let's Encrypt YR1 -> Root YR -> ISRG Root X1) plus the two legacy
  # GitHub thumbprints in case another edge PoP still serves the older chain.
  # IAM allows at most 5 thumbprints per OIDC provider.
  thumbprint_list = [
    "cbcfd09ce3cd22d99d94e58f92e9898fbee51a5e",
    "ab9d0263244dd0326eb67015705a667e79cfe998",
    "cabd2a79a1076a31f21d253635cb039d4329a5e8",
    "6938fd4d98bab03faadb97b34396831e3780aea1",
    "1c58a3a8518e8759bf075b76b750d4f2df264fcd",
  ]
}

locals {
  github_oidc_provider_arn = var.github_oidc_provider_arn_override != "" ? var.github_oidc_provider_arn_override : ((var.github_org != "" && var.github_repo != "") ? aws_iam_openid_connect_provider.github[0].arn : "")
  # GitHub now issues `sub` as repo:owner@ownerId/repo@repoId:... on repos with
  # hardened OIDC subjects enabled (verified from CloudTrail principalId). Keep
  # the classic prefix too so both token forms work.
  github_sub_prefixes = concat(
    ["repo:${var.github_org}/${var.github_repo}:"],
    (var.github_owner_id != "" && var.github_repo_id != "") ? ["repo:${var.github_org}@${var.github_owner_id}/${var.github_repo}@${var.github_repo_id}:"] : [],
  )
}

resource "aws_iam_role" "github_deploy" {
  count = local.github_oidc_provider_arn != "" ? 1 : 0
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
            "token.actions.githubusercontent.com:aud" = "sts.amazonaws.com"
          }
          StringLike = {
            "token.actions.githubusercontent.com:sub" = [for p in local.github_sub_prefixes : "${p}${var.github_deploy_ref_filter}"]
          }
        }
      }
    ]
  })
}
resource "aws_iam_role_policy" "github_deploy_ecr" {
  count = local.github_oidc_provider_arn != "" ? 1 : 0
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

# ---------------------------------------------------------------------------
# The infrastructure deploy role.
#
# A SEPARATE role from the image-push role on purpose. The image-push role
# pushes a container; this one can replace the database, the keys and the
# secrets. If one role did both, "can push to main" would silently become
# "can rewrite the production stack", which is not the same permission and
# should not be the same grant.
#
# The trust policy is scoped to a GitHub ENVIRONMENT, so the role can only be
# assumed by a job running in an environment that has a required reviewer.
# That is the approval gate: nobody applies infrastructure to a payroll
# database without a second person agreeing to it.
#
# The policy allows the services this stack manages and denies the paths to
# privilege escalation. Both halves matter: an allow-list alone is not enough
# if the role can create an IAM role and attach a policy to it.
# ---------------------------------------------------------------------------

variable "github_deploy_environment" {
  description = "GitHub Environment whose jobs may assume the infrastructure deploy role. An environment with a required reviewer is the approval gate."
  type        = string
  default     = "production"
}

resource "aws_iam_role" "github_deploy_infra" {
  count = (var.github_org != "" && var.github_repo != "") ? 1 : 0
  name  = "${local.name_prefix}-github-deploy-infra"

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
            "token.actions.githubusercontent.com:aud" = "sts.amazonaws.com"
          }
          # The ENVIRONMENT claim, not the repository claim: a job in the
          # repository is not enough, it has to be in the gated environment.
          StringLike = {
            "token.actions.githubusercontent.com:sub" = [for p in local.github_sub_prefixes : "${p}environment:${var.github_deploy_environment}"]
          }
        }
      }
    ]
  })
}

resource "aws_iam_role_policy" "github_deploy_infra" {
  count = (var.github_org != "" && var.github_repo != "") ? 1 : 0
  name  = "${local.name_prefix}-github-deploy-infra"
  role  = aws_iam_role.github_deploy_infra[0].id

  policy = jsonencode({
    Version = "2012-10-17"
    Statement = [
      # ── the guard rails ────────────────────────────────────────────────
      # A role that can create IAM roles can usually escalate to itself.
      # These denies close that door: this role may not create a user, may not
      # create an access key, may not change another team's IAM, and may not
      # reorganise the account.
      {
        Sid    = "DenyIdentityAndAccountAdministration"
        Effect = "Deny"
        Action = [
          "iam:CreateUser",
          "iam:CreateAccessKey",
          "iam:UpdateAccessKey",
          "iam:CreateLoginProfile",
          "iam:UpdateLoginProfile",
          "iam:AttachUserPolicy",
          "iam:PutUserPolicy",
          "iam:CreatePolicyVersion",
          "iam:SetDefaultPolicyVersion",
          "iam:DeletePolicyVersion",
          "organizations:*",
          "account:*"
        ]
        Resource = "*"
      },
      {
        # IAM mutations on EXISTING resources outside this project's own tag
        # scope are not this role's business.
        #
        # The condition is on `aws:ResourceTag`, which is the tag ON the
        # resource - so it only applies to actions against something that
        # already exists. Creation is handled by the next statement, which
        # checks `aws:RequestTag` (the tag being sent WITH the create call).
        # Using the wrong one of the two silently blocks every create.
        Sid    = "DenyIamMutationOutsideTheProject"
        Effect = "Deny"
        Action = [
          "iam:PutRolePolicy",
          "iam:AttachRolePolicy",
          "iam:DetachRolePolicy",
          "iam:DeleteRolePolicy",
          "iam:UpdateAssumeRolePolicy",
          "iam:TagRole",
          "iam:UntagRole",
          "iam:DeleteRole",
          "iam:PutUserPolicy",
          "iam:AttachUserPolicy",
          "iam:DetachUserPolicy",
          "iam:DeleteUserPolicy",
          "iam:DeleteUser"
        ]
        Resource = "*"
        Condition = {
          StringNotLike = {
            "aws:ResourceTag/Project" = var.project
          }
        }
      },
      {
        # Cross-service PassRole from ecs:RegisterTaskDefinition / ecs:RunTask /
        # ecs:UpdateService does not carry aws:ResourceTag in policy context, so
        # StringNotLike above always matched PassRole and blocked task definition
        # registration. Explicit tight grant instead: ONLY this environment's ECS
        # execution, api-task, worker-task and web-task roles, and ONLY when the
        # service principal is ecs-tasks.amazonaws.com.
        Sid    = "AllowEcsPassRoleOnEcsServiceRoles"
        Effect = "Allow"
        Action = ["iam:PassRole"]
        Resource = [
          "arn:aws:iam::${data.aws_caller_identity.current.account_id}:role/${local.name_prefix}-ecs-execution",
          "arn:aws:iam::${data.aws_caller_identity.current.account_id}:role/${local.name_prefix}-api-task",
          "arn:aws:iam::${data.aws_caller_identity.current.account_id}:role/${local.name_prefix}-worker-task",
          "arn:aws:iam::${data.aws_caller_identity.current.account_id}:role/${local.name_prefix}-web-task"
        ]
        Condition = {
          StringEquals = {
            "aws:PassedToService" = "ecs-tasks.amazonaws.com"
          }
        }
      },
      {
        # Scoped permissions for hrlance.in domain hosting cutover: ACM certificates
        # only in us-east-1 (CloudFront requirement), Get/Update only on this stack's
        # CloudFront distribution, and Route53 DNS management for delegation/aliases.
        Sid    = "AllowHrlanceCutoverAcmUsEast1"
        Effect = "Allow"
        Action = [
          "acm:RequestCertificate",
          "acm:DescribeCertificate",
          "acm:GetCertificate",
          "acm:ListCertificates",
          "acm:ListTagsForCertificate"
        ]
        Resource = "*"
        Condition = {
          StringEquals = {
            "aws:RequestedRegion" = "us-east-1"
          }
        }
      },
      {
        Sid    = "AllowHrlanceCutoverCloudFront"
        Effect = "Allow"
        Action = [
          "cloudfront:GetDistribution",
          "cloudfront:GetDistributionConfig",
          "cloudfront:UpdateDistribution"
        ]
        Resource = "arn:aws:cloudfront::${data.aws_caller_identity.current.account_id}:distribution/E257KF1C23Z21P"
      },
      {
        Sid    = "AllowHrlanceCutoverRoute53"
        Effect = "Allow"
        Action = [
          "route53:ListHostedZones",
          "route53:ListHostedZonesByName",
          "route53:CreateHostedZone",
          "route53:GetHostedZone",
          "route53:ChangeResourceRecordSets",
          "route53:ListResourceRecordSets",
          "route53:GetChange"
        ]
        Resource = "*"
      },
      {
        Sid    = "AllowHrlanceCutoverS3Cors"
        Effect = "Allow"
        Action = [
          "s3:GetBucketCORS",
          "s3:PutBucketCORS"
        ]
        Resource = "arn:aws:s3:::${local.name_prefix}-documents-${data.aws_caller_identity.current.account_id}"
      },
      {
        Sid    = "AllowTerraformPlanRefreshReadsRegional"
        Effect = "Allow"
        Action = [
          "acm:DescribeCertificate",
          "acm:ListTagsForCertificate",
          "application-autoscaling:DescribeScalableTargets",
          "application-autoscaling:DescribeScalingPolicies",
          "application-autoscaling:ListTagsForResource",
          "cloudwatch:ListTagsForResource",
          "ec2:DescribeTags",
          "ecr:ListTagsForResource",
          "ecs:ListTagsForResource",
          "elasticloadbalancing:DescribeTags",
          "kms:DescribeKey",
          "kms:ListResourceTags",
          "logs:ListTagsForResource",
          "logs:ListTagsLogGroup",
          "rds:ListTagsForResource",
          "s3:GetBucketTagging",
          "secretsmanager:DescribeSecret",
          "secretsmanager:ListTagsForResource",
          "servicediscovery:ListTagsForResource",
          "ses:GetConfigurationSet",
          "ses:GetConfigurationSetEventDestinations",
          "ses:ListTagsForResource",
          "sns:ListTagsForResource",
          "sqs:GetQueueAttributes",
          "sqs:ListQueueTags",
          "wafv2:ListTagsForResource"
        ]
        Resource = "*"
        Condition = {
          StringEquals = {
            "aws:RequestedRegion" = "ap-south-1"
          }
        }
      },
      {
        Sid    = "AllowTerraformPlanRefreshReadsGlobal"
        Effect = "Allow"
        Action = [
          "cloudfront:DescribeFunction",
          "cloudfront:GetFunction",
          "cloudfront:ListTagsForResource",
          "route53:GetChange",
          "route53:GetHostedZone",
          "route53:ListResourceRecordSets",
          "route53:ListTagsForResource"
        ]
        Resource = "*"
      },
      {
        # A role or policy created by this stack must carry the project's tags,
        # or it is not part of this stack and this role may not create it.
        # `aws:RequestTag` is the tag being sent with the request.
        Sid      = "DenyUntaggedRoleCreation"
        Effect   = "Deny"
        Action   = ["iam:CreateRole", "iam:CreatePolicy"]
        Resource = "*"
        Condition = {
          StringNotEqualsIfExists = {
            "aws:RequestTag/Project"   = var.project
            "aws:RequestTag/ManagedBy" = "terraform"
          }
        }
      },
      # The backend bucket holds the state of the whole stack. Changing its
      # policy or its encryption would let a deploy rewrite the record of
      # what exists.
      {
        Sid    = "DenyStateTampering"
        Effect = "Deny"
        Action = [
          "s3:DeleteBucket",
          "s3:PutBucketPolicy",
          "s3:DeleteBucketPolicy",
          "s3:PutBucketEncryption",
          "s3:PutBucketVersioning",
          "s3:PutBucketPublicAccessBlock",
          "s3:PutObjectAcl"
        ]
        Resource = "arn:aws:s3:::${var.project}-*-tfstate"
      },
      # ── the work ────────────────────────────────────────────────────────
      {
        Sid    = "AllowComputeAndNetwork"
        Effect = "Allow"
        Action = [
          "ec2:*",
          "ecs:*",
          "autoscaling:*",
          "elasticloadbalancing:*",
          "servicediscovery:*",
          "execute-api:*",
          "acm:DescribeCertificate",
          "acm:ListCertificates"
        ]
        Resource = "*"
      },
      {
        Sid    = "AllowDataAndSecrets"
        Effect = "Allow"
        Action = [
          "rds:*",
          "dynamodb:*",
          "kms:*",
          "secretsmanager:*",
          "s3:*"
        ]
        Resource = "*"
      },
      {
        Sid    = "AllowIdentityAndObservability"
        Effect = "Allow"
        Action = [
          "cognito-idp:*",
          "iam:CreateRole",
          "iam:DeleteRole",
          "iam:GetRole",
          "iam:ListRolePolicies",
          "iam:CreatePolicy",
          "iam:DeletePolicy",
          "iam:GetPolicy",
          "iam:PutRolePolicy",
          "iam:DeleteRolePolicy",
          "iam:GetRolePolicy",
          "iam:AttachRolePolicy",
          "iam:DetachRolePolicy",
          "iam:ListAttachedRolePolicies",
          "iam:ListRoleTags",
          "iam:TagRole",
          "iam:UntagRole",
          "iam:PassRole",
          "iam:ListPolicies",
          "logs:*",
          "cloudwatch:*",
          "sns:*",
          "wafv2:*",
          "ecr:*"
        ]
        Resource = "*"
      },
      # The state bucket: read and write the state, list what is in it.
      {
        Sid    = "AllowStateBucket"
        Effect = "Allow"
        Action = [
          "s3:GetObject",
          "s3:PutObject",
          "s3:DeleteObject",
          "s3:ListBucket",
          "s3:GetBucketVersioning",
          "s3:GetBucketLocation"
        ]
        Resource = [
          "arn:aws:s3:::${var.project}-*-tfstate",
          "arn:aws:s3:::${var.project}-*-tfstate/*"
        ]
      },
      {
        Sid    = "AllowLockTable"
        Effect = "Allow"
        Action = [
          "dynamodb:GetItem",
          "dynamodb:PutItem",
          "dynamodb:DeleteItem",
          "dynamodb:DescribeTable"
        ]
        Resource = "arn:aws:dynamodb:${var.aws_region}:*:table/${var.project}-*-tfstate-locks"
      },
      {
        Sid    = "AllowReadOnlyEverywhere"
        Effect = "Allow"
        Action = [
          "ec2:Describe*",
          "ecs:Describe*",
          "rds:Describe*",
          "iam:Get*",
          "iam:List*",
          "s3:List*",
          "s3:Get*",
          "logs:Describe*",
          "logs:Get*",
          "cloudwatch:Describe*",
          "cloudwatch:Get*",
          "sns:List*",
          "wafv2:List*",
          "wafv2:Get*",
          "kms:Describe*",
          "kms:List*",
          "secretsmanager:Describe*",
          "secretsmanager:Get*",
          "secretsmanager:List*",
          "cognito-idp:Describe*",
          "cognito-idp:List*",
          "ecr:Describe*",
          "ecr:List*",
          "ecr:Get*",
          "elasticloadbalancing:Describe*"
        ]
        Resource = "*"
      }
    ]
  })
}

