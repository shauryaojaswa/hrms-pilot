# ---------------------------------------------------------------------------
# IAM
#
# Three roles, no wildcards on resources except the two actions AWS requires
# globally (ecr:GetAuthorizationToken and logs:CreateLogStream scoped to our
# log groups):
#   - execution: pull the image, write logs, inject the DB secrets
#   - api task:   read rule-packs, read/write payslips
#   - worker:     same as api plus exports writes (the job queue itself is the
#                 Postgres outbox, so no SQS permissions are needed)
# ---------------------------------------------------------------------------

data "aws_iam_policy_document" "ecs_tasks_assume_role" {
  statement {
    effect  = "Allow"
    actions = ["sts:AssumeRole"]

    principals {
      type        = "Service"
      identifiers = ["ecs-tasks.amazonaws.com"]
    }
  }
}

resource "aws_iam_role" "ecs_execution" {
  name               = "${local.name_prefix}-ecs-execution"
  description        = "ECS agent: ECR pull, CloudWatch Logs, secret injection"
  assume_role_policy = data.aws_iam_policy_document.ecs_tasks_assume_role.json
}

data "aws_iam_policy_document" "ecs_execution" {
  statement {
    sid       = "EcrAuthorizationToken"
    effect    = "Allow"
    actions   = ["ecr:GetAuthorizationToken"]
    resources = ["*"]
  }

  statement {
    sid    = "EcrPullApiImage"
    effect = "Allow"
    actions = [
      "ecr:BatchCheckLayerAvailability",
      "ecr:GetDownloadUrlForLayer",
      "ecr:BatchGetImage",
    ]
    resources = [aws_ecr_repository.api.arn, aws_ecr_repository.web.arn, aws_ecr_repository.clamav.arn]
  }

  statement {
    sid    = "WriteOwnLogGroups"
    effect = "Allow"
    actions = [
      "logs:CreateLogStream",
      "logs:PutLogEvents",
    ]
    resources = [
      "${aws_cloudwatch_log_group.api.arn}:*",
      "${aws_cloudwatch_log_group.worker.arn}:*",
      "${aws_cloudwatch_log_group.pgbouncer.arn}:*",
      "${aws_cloudwatch_log_group.web.arn}:*",
      "${aws_cloudwatch_log_group.clamav.arn}:*",
    ]
  }

  # App database/encryption secrets, plus explicitly configured SMTP secret
  # ARNs (empty strings removed by compact() — empty by default so the policy
  # is unchanged unless SMTP credentials are configured).
  statement {
    sid     = "ReadDatabaseSecretsOnly"
    effect  = "Allow"
    actions = ["secretsmanager:GetSecretValue"]
    resources = concat([
      aws_secretsmanager_secret.database_url.arn,
      aws_secretsmanager_secret.database_direct_url.arn,
      aws_secretsmanager_secret.session.arn,
      aws_secretsmanager_secret.identifier_encryption.arn,
    ], local.email_secret_arns_for_iam)
  }
}

resource "aws_iam_policy" "ecs_execution" {
  name        = "${local.name_prefix}-ecs-execution"
  description = "Least-privilege policy for the ECS execution role"
  policy      = data.aws_iam_policy_document.ecs_execution.json
}

resource "aws_iam_role_policy_attachment" "ecs_execution" {
  role       = aws_iam_role.ecs_execution.name
  policy_arn = aws_iam_policy.ecs_execution.arn
}

# ---------------------------------------------------------------------------
# API task role
# ---------------------------------------------------------------------------

resource "aws_iam_role" "ecs_task_api" {
  name               = "${local.name_prefix}-api-task"
  description        = "Runtime role for the NestJS api container"
  assume_role_policy = data.aws_iam_policy_document.ecs_tasks_assume_role.json
}

data "aws_iam_policy_document" "api" {
  statement {
    sid       = "ListDocumentsBucket"
    effect    = "Allow"
    actions   = ["s3:ListBucket"]
    resources = [aws_s3_bucket.documents.arn]
  }

  statement {
    sid    = "ReadRulePacks"
    effect = "Allow"
    actions = [
      "s3:GetObject",
    ]
    resources = ["${aws_s3_bucket.documents.arn}/rule-packs/*"]
  }

  statement {
    sid    = "ReadWritePayslips"
    effect = "Allow"
    actions = [
      "s3:GetObject",
      "s3:PutObject",
    ]
    resources = ["${aws_s3_bucket.documents.arn}/payslips/*"]
  }

  # The employee document vault and the offer letters (design §2.2).
  #
  # The objects live under `documents/<tenant>/<employee>/<documentId>/<name>`
  # and `letters/<tenant>/<employee>/<letterId>.pdf` in the same bucket. The
  # grant is on the PREFIX, not on the bucket: the api task may read and
  # write employee documents and offer letters, and nothing else. There is
  # no lifecycle rule on `documents/` - a prefix that expires is an evidence
  # that disappears - and the bucket policy still denies any upload that does
  # not carry the KMS encryption.
  statement {
    sid    = "ReadWriteEmployeeDocuments"
    effect = "Allow"
    actions = [
      "s3:GetObject",
      "s3:PutObject",
    ]
    resources = [
      "${aws_s3_bucket.documents.arn}/documents/*",
      "${aws_s3_bucket.documents.arn}/letters/*",
    ]
  }

  statement {
    sid    = "UseDocumentsKey"
    effect = "Allow"
    actions = [
      "kms:Decrypt",
      "kms:GenerateDataKey",
    ]
    resources = [aws_kms_key.s3.arn]
  }
}

resource "aws_iam_policy" "api" {
  name        = "${local.name_prefix}-api-task"
  description = "S3 access for the api container"
  policy      = data.aws_iam_policy_document.api.json
}

resource "aws_iam_role_policy_attachment" "api" {
  role       = aws_iam_role.ecs_task_api.name
  policy_arn = aws_iam_policy.api.arn
}

# Company client portal login administration is scoped as an inline policy on
# the API task role. The OIDC infra deploy role deliberately denies
# iam:CreatePolicyVersion on managed policies (managed policy history cannot be
# rewritten from CI), while allowing iam:PutRolePolicy on project-tagged roles.
data "aws_iam_policy_document" "client_logins" {
  statement {
    sid    = "ManageCompanyClientLogins"
    effect = "Allow"
    actions = [
      "cognito-idp:AdminCreateUser",
      "cognito-idp:AdminDeleteUser",
      "cognito-idp:AdminDisableUser",
      "cognito-idp:AdminEnableUser",
      "cognito-idp:AdminGetUser",
      "cognito-idp:AdminSetUserPassword",
      "cognito-idp:AdminUpdateUserAttributes",
    ]
    resources = [aws_cognito_user_pool.main.arn]
  }
}

resource "aws_iam_role_policy" "client_logins" {
  name   = "${local.name_prefix}-api-client-logins"
  role   = aws_iam_role.ecs_task_api.name
  policy = data.aws_iam_policy_document.client_logins.json
}

# ---------------------------------------------------------------------------
# Worker task role
# ---------------------------------------------------------------------------

resource "aws_iam_role" "ecs_task_worker" {
  name               = "${local.name_prefix}-worker-task"
  description        = "Runtime role for the payroll/PDF/export worker"
  assume_role_policy = data.aws_iam_policy_document.ecs_tasks_assume_role.json
}

data "aws_iam_policy_document" "worker" {
  statement {
    sid       = "ListDocumentsBucket"
    effect    = "Allow"
    actions   = ["s3:ListBucket"]
    resources = [aws_s3_bucket.documents.arn]
  }

  statement {
    sid       = "ReadRulePacks"
    effect    = "Allow"
    actions   = ["s3:GetObject"]
    resources = ["${aws_s3_bucket.documents.arn}/rule-packs/*"]
  }

  statement {
    sid    = "ReadWritePayslipsAndExports"
    effect = "Allow"
    actions = [
      "s3:GetObject",
      "s3:PutObject",
      "s3:DeleteObject",
    ]
    resources = [
      "${aws_s3_bucket.documents.arn}/payslips/*",
      "${aws_s3_bucket.documents.arn}/exports/*",
    ]
  }

  statement {
    sid    = "UseDocumentsKey"
    effect = "Allow"
    actions = [
      "kms:Decrypt",
      "kms:GenerateDataKey",
    ]
    resources = [aws_kms_key.s3.arn]
  }
}

resource "aws_iam_policy" "worker" {
  name        = "${local.name_prefix}-worker-task"
  description = "S3 access for the worker container"
  policy      = data.aws_iam_policy_document.worker.json
}

resource "aws_iam_role_policy_attachment" "worker" {
  role       = aws_iam_role.ecs_task_worker.name
  policy_arn = aws_iam_policy.worker.arn
}

resource "aws_iam_role" "ecs_task_web" {
  name               = "${local.name_prefix}-web-task"
  description        = "Runtime role for the Next.js web container (no AWS permissions required)"
  assume_role_policy = data.aws_iam_policy_document.ecs_tasks_assume_role.json
}
