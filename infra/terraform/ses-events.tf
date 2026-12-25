# Amazon SES transactional configuration set + bounce/complaint/delivery event
# pipeline into a durable SQS queue via SNS.
#
# Why this exists before a sender identity is even verified:
#   - Configuration set `hrms-prod-transactional` carries its own suppression
#     options (BOUNCE, COMPLAINT) alongside the account-level suppression list.
#   - Bounce, complaint, delivery and reject events publish to SNS topic
#     `hrms-prod-ses-events`, which fans out to SQS queue `hrms-prod-ses-events`
#     (SSE-SQS encrypted, 14-day retention, auto-confirmed subscription).
#   - Once the owner verifies a sender identity, attaching this configuration
#     set as the identity's default (`sesv2 put-email-identity-configuration-set-attributes`
#     --email-identity <id> --configuration-set-name hrms-prod-transactional)
#     gives every email sent by SmtpNotificationTransport full event logging
#     with zero code changes (SmtpNotificationTransport needs no header for an
#     identity default configuration set).
#
# Note: event payloads contain recipient addresses (PII inside our own AWS
# account's encrypted SQS queue) — never print them in logs, reports or chat.

resource "aws_sns_topic" "ses_events" {
  name = "${local.name_prefix}-ses-events"
}

resource "aws_sns_topic_policy" "ses_events" {
  arn = aws_sns_topic.ses_events.arn

  policy = jsonencode({
    Version = "2012-10-17"
    Statement = [
      {
        Sid    = "AllowSesPublishFromThisAccount"
        Effect = "Allow"
        Principal = {
          Service = "ses.amazonaws.com"
        }
        Action   = "sns:Publish"
        Resource = aws_sns_topic.ses_events.arn
        Condition = {
          StringEquals = {
            "aws:SourceAccount" = data.aws_caller_identity.current.account_id
          }
        }
      },
    ]
  })
}

resource "aws_sqs_queue" "ses_events" {
  name                       = "${local.name_prefix}-ses-events"
  message_retention_seconds  = 1209600
  visibility_timeout_seconds = 60
  sqs_managed_sse_enabled    = true
}

resource "aws_sqs_queue_policy" "ses_events" {
  queue_url = aws_sqs_queue.ses_events.id

  policy = jsonencode({
    Version = "2012-10-17"
    Statement = [
      {
        Sid       = "AllowSnsSesEventsTopicSend"
        Effect    = "Allow"
        Principal = { Service = "sns.amazonaws.com" }
        Action    = "sqs:SendMessage"
        Resource  = aws_sqs_queue.ses_events.arn
        Condition = {
          ArnEquals = {
            "aws:SourceArn" = aws_sns_topic.ses_events.arn
          }
        }
      },
    ]
  })
}

resource "aws_sns_topic_subscription" "ses_events_sqs" {
  topic_arn            = aws_sns_topic.ses_events.arn
  protocol             = "sqs"
  endpoint             = aws_sqs_queue.ses_events.arn
  raw_message_delivery = false
}

resource "aws_sesv2_configuration_set" "transactional" {
  configuration_set_name = "${local.name_prefix}-transactional"

  reputation_options {
    reputation_metrics_enabled = true
  }

  sending_options {
    sending_enabled = true
  }

  suppression_options {
    suppressed_reasons = ["BOUNCE", "COMPLAINT"]
  }
}

resource "aws_sesv2_configuration_set_event_destination" "to_sns" {
  configuration_set_name = aws_sesv2_configuration_set.transactional.configuration_set_name
  event_destination_name = "${local.name_prefix}-ses-events-to-sns"

  depends_on = [aws_sns_topic_policy.ses_events]

  event_destination {
    enabled              = true
    matching_event_types = ["BOUNCE", "COMPLAINT", "DELIVERY", "REJECT"]

    sns_destination {
      topic_arn = aws_sns_topic.ses_events.arn
    }
  }
}
