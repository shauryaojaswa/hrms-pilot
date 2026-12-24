# Email delivery transport configuration (SMTP or Amazon SES SMTP endpoint).
#
# Defaults are deliberately EMPTY: with `notification_provider = ""` the
# application binds LoggingNotificationTransport, which refuses every message
# rather than claiming a delivery it never made (notification stays owed).
#
# When an operator supplies the sender address and Secrets Manager credentials
# and sets `notification_provider = "smtp"` (or `"ses"` for Amazon SES SMTP):
#   - API and worker task definitions get NOTIFICATION_PROVIDER, FROM, SMTP_PORT
#     and optional SMTP_HOST plus SMTP_USER / SMTP_PASS from Secrets Manager;
#   - both API and worker build the real SmtpNotificationTransport (see
#     apps/api/src/notifications/notification-transport.ts);
#   - no credentials are stored in Terraform state or plain tfvars, only secret
#     ARNs used via ECS `secrets` valueFrom.

variable "notification_provider" {
  description = "Notification transport provider: '' (refusing default, not configured), 'smtp' or 'ses' (SMTP transport)."
  type        = string
  default     = ""

  validation {
    condition     = contains(["", "smtp", "ses"], lower(var.notification_provider))
    error_message = "notification_provider must be '', 'smtp' or 'ses'."
  }
}

variable "notification_email_from" {
  description = "Sender From email address for notification and invite emails (must be verified with the SMTP/SES provider before sending)."
  type        = string
  default     = ""
}

variable "smtp_host" {
  description = "Explicit SMTP host. For provider 'ses' leave empty to default to email-smtp.<AWS_REGION>.amazonaws.com."
  type        = string
  default     = ""
}

variable "smtp_port" {
  description = "SMTP port (587 STARTTLS or 465 implicit TLS)."
  type        = number
  default     = 587
}

variable "smtp_user_secret_arn" {
  description = "Secrets Manager secret ARN containing the SMTP username value (injected as SMTP_USER)."
  type        = string
  default     = ""
}

variable "smtp_password_secret_arn" {
  description = "Secrets Manager secret ARN containing the SMTP password value (injected as SMTP_PASS)."
  type        = string
  default     = ""
}

# Pre-staged, least-privilege IAM user for SES SMTP (ap-south-1).
# The access key is created out-of-band and converted to an SES SMTP password
# so the secret NEVER enters Terraform state. Only the secret containers are
# managed here; secret values are written via Secrets Manager PutSecretValue.
resource "aws_iam_user" "ses_smtp" {
  name = "${local.name_prefix}-ses-smtp"
  path = "/hrms/"
}

resource "aws_iam_user_policy" "ses_smtp_send" {
  name = "${local.name_prefix}-ses-smtp-send"
  user = aws_iam_user.ses_smtp.name

  policy = jsonencode({
    Version = "2012-10-17"
    Statement = [
      {
        Sid      = "SendRawEmailOnly"
        Effect   = "Allow"
        Action   = ["ses:SendRawEmail", "ses:SendEmail"]
        Resource = "*"
      },
    ]
  })
}

resource "aws_secretsmanager_secret" "smtp_user" {
  name                    = "${local.name_prefix}/smtp-user"
  description             = "SMTP username for notification transport (plaintext secret value, injected as SMTP_USER)"
  recovery_window_in_days = local.is_prod ? 30 : 0
}

resource "aws_secretsmanager_secret" "smtp_password" {
  name                    = "${local.name_prefix}/smtp-password"
  description             = "SMTP password for notification transport (plaintext secret value, injected as SMTP_PASS)"
  recovery_window_in_days = local.is_prod ? 30 : 0
}

locals {
  effective_smtp_user_secret_arn     = var.smtp_user_secret_arn != "" ? var.smtp_user_secret_arn : aws_secretsmanager_secret.smtp_user.arn
  effective_smtp_password_secret_arn = var.smtp_password_secret_arn != "" ? var.smtp_password_secret_arn : aws_secretsmanager_secret.smtp_password.arn

  email_secret_arns_for_iam = compact(concat(
    var.smtp_user_secret_arn != "" ? [var.smtp_user_secret_arn] : [],
    var.smtp_password_secret_arn != "" ? [var.smtp_password_secret_arn] : [],
    var.notification_provider != "" ? [local.effective_smtp_user_secret_arn, local.effective_smtp_password_secret_arn] : [],
  ))

  email_container_environment = concat(
    var.notification_provider != "" ? [{ name = "NOTIFICATION_PROVIDER", value = lower(var.notification_provider) }] : [],
    var.notification_email_from != "" ? [{ name = "NOTIFICATION_EMAIL_FROM", value = var.notification_email_from }] : [],
    var.smtp_host != "" ? [{ name = "SMTP_HOST", value = var.smtp_host }] : [],
    var.notification_provider != "" ? [{ name = "SMTP_PORT", value = tostring(var.smtp_port) }] : [],
  )

  # SMTP secrets are attached to task definitions only once a provider is
  # selected, so pre-staged secrets never gate task startup while email is off.
  email_container_secrets = var.notification_provider != "" ? [
    { name = "SMTP_USER", valueFrom = local.effective_smtp_user_secret_arn },
    { name = "SMTP_PASS", valueFrom = local.effective_smtp_password_secret_arn },
  ] : []
}
