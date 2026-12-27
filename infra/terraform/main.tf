data "aws_caller_identity" "current" {}

data "aws_availability_zones" "available" {
  state = "available"
}

locals {
  is_prod     = var.environment == "prod"
  name_prefix = "${var.project}-${var.environment}"

  # The environment NAME ("prod", "staging") is not the same thing as
  # NODE_ENV. The API's fail-closed contract keys on NODE_ENV=production:
  # without it the process starts without its Cognito configuration, its
  # session secret or its encryption key - and the session cookie is not
  # marked Secure, so a browser refuses to keep it.
  #
  # The deployed tasks used to set NODE_ENV=var.environment, which is "prod" -
  # so the guard did NOT engage in production, and the cookie went out without
  # `Secure`. Every DEPLOYED environment is "production" for this purpose;
  # only a laptop is "development".
  is_deployed = contains(["prod", "staging"], var.environment)
  node_env    = local.is_deployed ? "production" : "development"

  # Two AZs only: the workload fits in one AZ, the second AZ exists for ALB and
  # (in prod) RDS Multi-AZ, not for extra NAT gateways.
  azs = slice(data.aws_availability_zones.available.names, 0, 2)

  tags = {
    Project     = var.project
    Environment = var.environment
    ManagedBy   = "terraform"
  }

  app_origin         = var.app_origin != "" ? var.app_origin : "https://${var.domain_name}"
  cloudfront_primary = var.use_cloudfront && length(var.cloudfront_aliases) > 0
  https_enabled      = var.certificate_arn != ""
  # When CloudFront is in front of the ALB (use_cloudfront), the browser reaches
  # the app over HTTPS on CloudFront's own hostname even though the ALB itself
  # only has an HTTP listener. Everything the browser is sent to must say https.
  public_scheme = (local.https_enabled || var.use_cloudfront) ? "https" : "http"
  # With a certificate the API lives on api.<domain>; without one (the
  # CloudFront test host) the API and the web share the one hostname, and the
  # ALB splits them by path instead of by host.
  api_public_base_url = var.api_public_base_url != "" ? var.api_public_base_url : (var.use_cloudfront ? "https://${var.domain_name}" : "${local.https_enabled ? "https" : "http"}://api.${var.domain_name}")
  # §12 F-24 cookie-domain guard: mirrors apps/api/src/config.ts sameHost().
  # When API_PUBLIC_URL and WEB_APP_URL share one host (canonical single-origin
  # behind ALB path routing, as the hrlance.in cutover sets), the session cookie
  # MUST be host-only (COOKIE_DOMAIN=""); only sibling hosts use a parent domain.
  web_app_url           = "${local.public_scheme}://${var.domain_name}"
  api_host_for_cookie   = split("/", trimprefix(trimprefix(local.api_public_base_url, "https://"), "http://"))[0]
  web_host_for_cookie   = split("/", trimprefix(trimprefix(local.web_app_url, "https://"), "http://"))[0]
  same_host_api         = local.api_host_for_cookie == local.web_host_for_cookie
  session_cookie_domain = (var.use_cloudfront || local.same_host_api) ? "" : ".${var.domain_name}"
  cognito_domain_prefix = var.cognito_domain_prefix != "" ? var.cognito_domain_prefix : "hrms-${var.environment}-${data.aws_caller_identity.current.account_id}"

  # PgBouncer is registered in Cloud Map, so the app never needs a task IP.
  pgbouncer_host = "pgbouncer.${aws_service_discovery_private_dns_namespace.internal.name}"
  pgbouncer_port = 6432

  db_backup_retention = var.db_backup_retention_days
}

# Alarms publish here; the email subscription is optional.
resource "aws_sns_topic" "alerts" {
  name = "${local.name_prefix}-alerts"
}

resource "aws_sns_topic_subscription" "alarm_email" {
  count     = var.alarm_email != "" ? 1 : 0
  topic_arn = aws_sns_topic.alerts.arn
  protocol  = "email"
  endpoint  = var.alarm_email
}

# A prod deploy without HTTPS is a misconfiguration worth surfacing at plan time.
# check blocks warn instead of failing, so dev can still run HTTP-only.
check "https_in_prod" {
  assert {
    condition     = !local.is_prod || local.https_enabled || var.use_cloudfront
    error_message = "Prod should set certificate_arn (or put CloudFront in front with use_cloudfront): without either the ALB only has an HTTP listener."
  }
}

resource "aws_cloudwatch_dashboard" "main" {
  dashboard_name = "${local.name_prefix}-overview"

  dashboard_body = jsonencode({
    widgets = [
      {
        type   = "metric"
        x      = 0
        y      = 0
        width  = 12
        height = 6
        properties = {
          title   = "ALB requests, 5xx and p95 latency"
          region  = var.aws_region
          view    = "timeSeries"
          stacked = false
          metrics = [
            ["AWS/ApplicationELB", "RequestCount", "LoadBalancer", aws_lb.app.arn_suffix],
            [".", "HTTPCode_Target_5XX_Count", ".", "."],
            [".", "TargetResponseTime", ".", ".", { stat = "p95" }],
            [".", "UnHealthyHostCount", "TargetGroup", aws_lb_target_group.api.arn_suffix, "LoadBalancer", aws_lb.app.arn_suffix],
          ]
          period = 300
          stat   = "Sum"
        }
      },
      {
        type   = "metric"
        x      = 12
        y      = 0
        width  = 12
        height = 6
        properties = {
          title  = "ECS CPU and memory (api / worker / pgbouncer)"
          region = var.aws_region
          view   = "timeSeries"
          metrics = [
            ["AWS/ECS", "CPUUtilization", "ClusterName", aws_ecs_cluster.main.name, "ServiceName", aws_ecs_service.api.name],
            [".", "MemoryUtilization", ".", ".", ".", "."],
            ["AWS/ECS", "CPUUtilization", "ClusterName", aws_ecs_cluster.main.name, "ServiceName", aws_ecs_service.worker.name],
            [".", "MemoryUtilization", ".", ".", ".", "."],
            ["AWS/ECS", "CPUUtilization", "ClusterName", aws_ecs_cluster.main.name, "ServiceName", aws_ecs_service.pgbouncer.name],
          ]
          period = 300
          stat   = "Average"
        }
      },
      {
        type   = "metric"
        x      = 0
        y      = 6
        width  = 12
        height = 6
        properties = {
          title  = "RDS PostgreSQL"
          region = var.aws_region
          view   = "timeSeries"
          metrics = [
            ["AWS/RDS", "CPUUtilization", "DBInstanceIdentifier", aws_db_instance.main.identifier],
            [".", "DatabaseConnections", ".", "."],
            [".", "FreeStorageSpace", ".", "."],
            [".", "ReadLatency", ".", "."],
            [".", "WriteLatency", ".", "."],
          ]
          period = 300
          stat   = "Average"
        }
      },
      {
        type   = "metric"
        x      = 12
        y      = 6
        width  = 12
        height = 6
        properties = {
          title  = "WAF blocked vs allowed requests"
          region = var.aws_region
          view   = "timeSeries"
          metrics = [
            ["AWS/WAFV2", "BlockedRequests", "WebACL", aws_wafv2_web_acl.app.name, "Region", var.aws_region, "Rule", "ALL"],
            [".", "AllowedRequests", ".", ".", ".", ".", ".", "."],
          ]
          period = 300
          stat   = "Sum"
        }
      },
    ]
  })
}
