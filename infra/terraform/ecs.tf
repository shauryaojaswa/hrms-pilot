# ---------------------------------------------------------------------------
# ECS Fargate: api, worker, PgBouncer
#
# One ECR repository holds the API image; the worker runs the same image with
# a different command. Everything runs in the private subnets with no public
# IPs.
# ---------------------------------------------------------------------------

resource "aws_ecr_repository" "api" {
  name                 = "${local.name_prefix}-api"
  image_tag_mutability = "IMMUTABLE"

  image_scanning_configuration {
    scan_on_push = true
  }

  encryption_configuration {
    encryption_type = "AES256"
  }
}

# Why three rules instead of "last 10 images":
# Each Docker build push uploads one tagged manifest list plus TWO untagged
# child/attestation manifests. A single `tagStatus = "any", countNumber = 10`
# rule counts those untagged manifests against the 10, leaving only ~3 tagged
# images and letting ECR's daily sweep expire `db-tools-*` or `v1-*` tags that
# production task definitions still reference (observed live on 25 Dec when
# `db-tools-20261224-69e3704` vanished from ECR and db-tools tasks failed with
# CannotPullContainerError). Protect deploy prefixes in their own rule, cap
# untagged manifests separately and keep last 20 CI SHA tags for rollback.

resource "aws_ecr_lifecycle_policy" "api" {
  repository = aws_ecr_repository.api.name

  policy = jsonencode({
    rules = [
      {
        rulePriority = 1
        description  = "Keep at most 5 untagged manifests per repository"
        selection = {
          tagStatus   = "untagged"
          countType   = "imageCountMoreThan"
          countNumber = 5
        }
        action = {
          type = "expire"
        }
      },
      {
        rulePriority = 2
        description  = "Keep last 20 v1-* and db-tools-* deployment tags (never evicted by CI SHA pushes)"
        selection = {
          tagStatus     = "tagged"
          tagPrefixList = ["v1-", "db-tools-"]
          countType     = "imageCountMoreThan"
          countNumber   = 20
        }
        action = {
          type = "expire"
        }
      },
      {
        rulePriority = 3
        description  = "Keep last 20 other tagged images (CI full-SHA tags)"
        selection = {
          tagStatus      = "tagged"
          tagPatternList = ["*"]
          countType      = "imageCountMoreThan"
          countNumber    = 20
        }
        action = {
          type = "expire"
        }
      },
    ]
  })
}

resource "aws_ecr_repository" "web" {
  name                 = "${local.name_prefix}-web"
  image_tag_mutability = "IMMUTABLE"

  image_scanning_configuration {
    scan_on_push = true
  }

  encryption_configuration {
    encryption_type = "AES256"
  }
}

resource "aws_ecr_lifecycle_policy" "web" {
  repository = aws_ecr_repository.web.name

  policy = jsonencode({
    rules = [
      {
        rulePriority = 1
        description  = "Keep at most 5 untagged manifests per repository"
        selection = {
          tagStatus   = "untagged"
          countType   = "imageCountMoreThan"
          countNumber = 5
        }
        action = {
          type = "expire"
        }
      },
      {
        rulePriority = 2
        description  = "Keep last 20 v1-* deployment tags (never evicted by CI SHA pushes)"
        selection = {
          tagStatus     = "tagged"
          tagPrefixList = ["v1-"]
          countType     = "imageCountMoreThan"
          countNumber   = 20
        }
        action = {
          type = "expire"
        }
      },
      {
        rulePriority = 3
        description  = "Keep last 20 other tagged images (CI full-SHA tags)"
        selection = {
          tagStatus      = "tagged"
          tagPatternList = ["*"]
          countType      = "imageCountMoreThan"
          countNumber    = 20
        }
        action = {
          type = "expire"
        }
      },
    ]
  })
}

resource "aws_ecs_cluster" "main" {
  name = "${local.name_prefix}-cluster"

  setting {
    name  = "containerInsights"
    value = "enabled"
  }
}

resource "aws_cloudwatch_log_group" "api" {
  name              = "/ecs/${local.name_prefix}/api"
  retention_in_days = var.log_retention_days
}

resource "aws_cloudwatch_log_group" "worker" {
  name              = "/ecs/${local.name_prefix}/worker"
  retention_in_days = var.log_retention_days
}

resource "aws_cloudwatch_log_group" "pgbouncer" {
  name              = "/ecs/${local.name_prefix}/pgbouncer"
  retention_in_days = var.log_retention_days
}

resource "aws_cloudwatch_log_group" "web" {
  name              = "/ecs/${local.name_prefix}/web"
  retention_in_days = var.log_retention_days
}

# PgBouncer is reachable at pgbouncer.<namespace>:6432 through Cloud Map, so
# the DATABASE_URL never depends on a task IP.
resource "aws_service_discovery_private_dns_namespace" "internal" {
  name        = "${local.name_prefix}.internal"
  description = "Internal service discovery for ${local.name_prefix}"
  vpc         = aws_vpc.main.id
}

resource "aws_service_discovery_service" "pgbouncer" {
  name = "pgbouncer"

  dns_config {
    namespace_id = aws_service_discovery_private_dns_namespace.internal.id

    dns_records {
      ttl  = 10
      type = "A"
    }

    routing_policy = "MULTIVALUE"
  }
}

# ---------------------------------------------------------------------------
# Task definitions
# ---------------------------------------------------------------------------

resource "aws_ecs_task_definition" "api" {
  family                   = "${local.name_prefix}-api"
  requires_compatibilities = ["FARGATE"]
  network_mode             = "awsvpc"
  cpu                      = var.task_cpu
  memory                   = var.task_memory
  execution_role_arn       = aws_iam_role.ecs_execution.arn
  task_role_arn            = aws_iam_role.ecs_task_api.arn

  container_definitions = jsonencode([
    {
      name      = "api"
      image     = "${aws_ecr_repository.api.repository_url}:${var.image_tag}"
      essential = true
      cpu       = var.task_cpu
      memory    = var.task_memory

      portMappings = [
        {
          containerPort = var.api_container_port
          hostPort      = var.api_container_port
          protocol      = "tcp"
        }
      ]

      environment = concat([
        { name = "NODE_ENV", value = local.node_env },
        { name = "PORT", value = tostring(var.api_container_port) },
        { name = "AWS_REGION", value = var.aws_region },
        { name = "S3_BUCKET", value = aws_s3_bucket.documents.bucket },
        # The key the payslip objects are encrypted with. The bucket policy
        # DENIES any upload that does not carry `aws:kms` (s3.tf), and the
        # task role may use this key and no other (iam.tf), so the object
        # store is told which key to use rather than being left to guess.
        { name = "S3_KMS_KEY_ID", value = aws_kms_key.s3.arn },
        { name = "AUTH_MODE", value = "jwt" },
        { name = "COGNITO_USER_POOL_ID", value = aws_cognito_user_pool.main.id },
        { name = "COGNITO_CLIENT_ID", value = aws_cognito_user_pool_client.spa.id },
        { name = "COGNITO_ISSUER", value = "https://cognito-idp.${var.aws_region}.amazonaws.com/${aws_cognito_user_pool.main.id}" },
        # The hosted UI the browser is sent to, and where it comes back to.
        { name = "COGNITO_DOMAIN", value = "https://${aws_cognito_user_pool_domain.main.domain}.auth.${var.aws_region}.amazoncognito.com" },
        { name = "COGNITO_REDIRECT_URI", value = "${local.api_public_base_url}/v1/auth/callback" },
        { name = "API_PUBLIC_URL", value = local.api_public_base_url },
        { name = "WEB_APP_URL", value = local.web_app_url },
        # Session cookie scope mirrors config.ts sameHost(): host-only when the
        # web app and API share one host; parent domain on sibling hosts only.
        { name = "COOKIE_DOMAIN", value = local.session_cookie_domain },
        # The web app is the browser origin that calls this API. It defaults to
        # the app's own origin, because an empty CORS list means the browser
        # cannot call the API at all - and the API refuses to start without it.
        { name = "CORS_ORIGINS", value = var.cors_origins != "" ? var.cors_origins : local.app_origin },
        { name = "PGBOUNCER_HOST", value = local.pgbouncer_host },
        { name = "PGBOUNCER_PORT", value = tostring(local.pgbouncer_port) },
        { name = "PG_POOL_MAX", value = tostring(var.api_pool_max) },
        { name = "RATE_LIMIT_POOL_MAX", value = tostring(var.rate_limit_pool_max) },
      ], local.email_container_environment, local.clamav_api_environment)

      secrets = concat([
        { name = "DATABASE_URL", valueFrom = "${aws_secretsmanager_secret.database_direct_url.arn}:DIRECT_DATABASE_URL::" },
        { name = "APP_DATABASE_URL", valueFrom = "${aws_secretsmanager_secret.database_url.arn}:DATABASE_URL::" },
        { name = "SESSION_SECRET", valueFrom = "${aws_secretsmanager_secret.session.arn}:SESSION_SECRET::" },
        { name = "HRMS_IDENTIFIER_ENCRYPTION_KEY", valueFrom = "${aws_secretsmanager_secret.identifier_encryption.arn}:HRMS_IDENTIFIER_ENCRYPTION_KEY::" },
      ], local.email_container_secrets)

      logConfiguration = {
        logDriver = "awslogs"
        options = {
          "awslogs-group"         = aws_cloudwatch_log_group.api.name
          "awslogs-region"        = var.aws_region
          "awslogs-stream-prefix" = "api"
        }
      }

      healthCheck = {
        command     = ["CMD-SHELL", "node -e \"fetch('http://127.0.0.1:${var.api_container_port}/health/ready').then(r => process.exit(r.ok ? 0 : 1)).catch(() => process.exit(1))\""]
        interval    = 30
        timeout     = 5
        retries     = 3
        startPeriod = 60
      }
    }
  ])
}

resource "aws_ecs_task_definition" "worker" {
  family                   = "${local.name_prefix}-worker"
  requires_compatibilities = ["FARGATE"]
  network_mode             = "awsvpc"
  cpu                      = var.task_cpu
  memory                   = var.task_memory
  execution_role_arn       = aws_iam_role.ecs_execution.arn
  task_role_arn            = aws_iam_role.ecs_task_worker.arn

  container_definitions = jsonencode([
    {
      name      = "worker"
      image     = "${aws_ecr_repository.api.repository_url}:${var.image_tag}"
      essential = true
      cpu       = var.task_cpu
      memory    = var.task_memory
      command   = var.worker_command

      environment = concat([
        { name = "NODE_ENV", value = local.node_env },
        { name = "WORKER_MODE", value = "true" },
        { name = "AWS_REGION", value = var.aws_region },
        { name = "S3_BUCKET", value = aws_s3_bucket.documents.bucket },
        { name = "PGBOUNCER_HOST", value = local.pgbouncer_host },
        { name = "PGBOUNCER_PORT", value = tostring(local.pgbouncer_port) },
        { name = "PG_POOL_MAX", value = tostring(var.api_pool_max) },
      ], local.email_container_environment)

      secrets = concat([
        { name = "DATABASE_URL", valueFrom = "${aws_secretsmanager_secret.database_direct_url.arn}:DIRECT_DATABASE_URL::" },
        { name = "APP_DATABASE_URL", valueFrom = "${aws_secretsmanager_secret.database_url.arn}:DATABASE_URL::" },
      ], local.email_container_secrets)

      logConfiguration = {
        logDriver = "awslogs"
        options = {
          "awslogs-group"         = aws_cloudwatch_log_group.worker.name
          "awslogs-region"        = var.aws_region
          "awslogs-stream-prefix" = "worker"
        }
      }
    }
  ])
}

resource "aws_ecs_task_definition" "pgbouncer" {
  family                   = "${local.name_prefix}-pgbouncer"
  requires_compatibilities = ["FARGATE"]
  network_mode             = "awsvpc"
  cpu                      = var.pgbouncer_cpu
  memory                   = var.pgbouncer_memory
  execution_role_arn       = aws_iam_role.ecs_execution.arn

  container_definitions = jsonencode([
    {
      name      = "pgbouncer"
      image     = var.pgbouncer_image
      essential = true
      cpu       = var.pgbouncer_cpu
      memory    = var.pgbouncer_memory

      portMappings = [
        {
          containerPort = local.pgbouncer_port
          hostPort      = local.pgbouncer_port
          protocol      = "tcp"
        }
      ]

      environment = [
        { name = "DB_HOST", value = aws_db_instance.main.address },
        { name = "DB_PORT", value = "5432" },
        { name = "DB_NAME", value = var.db_name },
        { name = "DB_USER", value = var.db_app_username },
        # The pooler listens on LISTEN_PORT, and the image defaults it to
        # 5432 - while the secret's URL and this task's port mapping say 6432.
        # Without this the deployed pooler listened on 5432 and the API's
        # DATABASE_URL pointed at a port nobody was listening on: the deployed
        # API could never have reached its own database. It was found by
        # running the pooler locally, which is what the local production
        # stack is for.
        { name = "LISTEN_PORT", value = tostring(local.pgbouncer_port) },
        # Transaction pooling is mandatory: the app issues
        # SET LOCAL app.tenant_id per transaction, and session-level state
        # must never leak between clients.
        { name = "POOL_MODE", value = "transaction" },
        { name = "AUTH_TYPE", value = "scram-sha-256" },
        { name = "MAX_CLIENT_CONN", value = tostring(var.pgbouncer_max_client_conn) },
        { name = "DEFAULT_POOL_SIZE", value = tostring(var.pgbouncer_default_pool_size) },
        { name = "MIN_POOL_SIZE", value = "2" },
        { name = "RESERVE_POOL_SIZE", value = "5" },
        # rds.force_ssl = 1, so the pooler must speak TLS to Postgres.
        { name = "SERVER_TLS_SSLMODE", value = "require" },
        { name = "IGNORE_STARTUP_PARAMETERS", value = "extra_float_digits" },
        { name = "SERVER_RESET_QUERY", value = "DISCARD ALL" },
        { name = "LOG_CONNECTIONS", value = "0" },
        { name = "LOG_DISCONNECTIONS", value = "0" },
      ]

      secrets = [
        { name = "DB_PASSWORD", valueFrom = "${aws_secretsmanager_secret.database_url.arn}:DB_PASSWORD::" },
      ]

      logConfiguration = {
        logDriver = "awslogs"
        options = {
          "awslogs-group"         = aws_cloudwatch_log_group.pgbouncer.name
          "awslogs-region"        = var.aws_region
          "awslogs-stream-prefix" = "pgbouncer"
        }
      }
    }
  ])
}

# ---------------------------------------------------------------------------
# Services
# ---------------------------------------------------------------------------

resource "aws_ecs_service" "api" {
  name            = "api"
  cluster         = aws_ecs_cluster.main.id
  task_definition = aws_ecs_task_definition.api.arn
  desired_count   = var.api_desired_count
  launch_type     = "FARGATE"

  health_check_grace_period_seconds = 60

  deployment_circuit_breaker {
    enable   = true
    rollback = true
  }

  network_configuration {
    subnets          = aws_subnet.private[*].id
    security_groups  = [aws_security_group.api.id]
    assign_public_ip = false
  }

  load_balancer {
    target_group_arn = aws_lb_target_group.api.arn
    container_name   = "api"
    container_port   = var.api_container_port
  }

  depends_on = [aws_lb_listener_rule.api]
}

resource "aws_ecs_service" "worker" {
  name            = "worker"
  cluster         = aws_ecs_cluster.main.id
  task_definition = aws_ecs_task_definition.worker.arn
  desired_count   = var.worker_desired_count
  # Spot for the worker only: a payroll run is leased and resumable (ADR-006),
  # so an interrupted task is re-claimed and continues from its checkpoint.
  # The API stays on on-demand — it serves users.
  launch_type = var.worker_use_spot ? null : "FARGATE"

  # FARGATE_SPOT is a built-in ECS capacity provider: it is referenced by name,
  # never created as a resource.
  dynamic "capacity_provider_strategy" {
    for_each = var.worker_use_spot ? [1] : []
    content {
      capacity_provider = "FARGATE_SPOT"
      weight            = 1
    }
  }

  deployment_circuit_breaker {
    enable   = true
    rollback = true
  }

  network_configuration {
    subnets          = aws_subnet.private[*].id
    security_groups  = [aws_security_group.worker.id]
    assign_public_ip = false
  }
}

resource "aws_ecs_service" "pgbouncer" {
  name            = "pgbouncer"
  cluster         = aws_ecs_cluster.main.id
  task_definition = aws_ecs_task_definition.pgbouncer.arn
  desired_count   = 1
  launch_type     = "FARGATE"

  deployment_circuit_breaker {
    enable   = true
    rollback = true
  }

  network_configuration {
    subnets          = aws_subnet.private[*].id
    security_groups  = [aws_security_group.pgbouncer.id]
    assign_public_ip = false
  }

  service_registries {
    registry_arn = aws_service_discovery_service.pgbouncer.arn
  }
}

# ---------------------------------------------------------------------------
# Autoscaling: CPU target tracking, never below one task (no scale-to-zero).
# ---------------------------------------------------------------------------

resource "aws_appautoscaling_target" "api" {
  service_namespace  = "ecs"
  resource_id        = "service/${aws_ecs_cluster.main.name}/${aws_ecs_service.api.name}"
  scalable_dimension = "ecs:service:DesiredCount"
  min_capacity       = 1
  max_capacity       = var.api_max_capacity
}

resource "aws_appautoscaling_policy" "api_cpu" {
  name               = "${local.name_prefix}-api-cpu"
  policy_type        = "TargetTrackingScaling"
  resource_id        = aws_appautoscaling_target.api.resource_id
  scalable_dimension = aws_appautoscaling_target.api.scalable_dimension
  service_namespace  = aws_appautoscaling_target.api.service_namespace

  target_tracking_scaling_policy_configuration {
    target_value       = 60
    scale_in_cooldown  = 300
    scale_out_cooldown = 60

    predefined_metric_specification {
      predefined_metric_type = "ECSServiceAverageCPUUtilization"
    }
  }
}

resource "aws_appautoscaling_target" "worker" {
  service_namespace  = "ecs"
  resource_id        = "service/${aws_ecs_cluster.main.name}/${aws_ecs_service.worker.name}"
  scalable_dimension = "ecs:service:DesiredCount"
  min_capacity       = 1
  max_capacity       = var.worker_max_capacity
}

resource "aws_appautoscaling_policy" "worker_cpu" {
  name               = "${local.name_prefix}-worker-cpu"
  policy_type        = "TargetTrackingScaling"
  resource_id        = aws_appautoscaling_target.worker.resource_id
  scalable_dimension = aws_appautoscaling_target.worker.scalable_dimension
  service_namespace  = aws_appautoscaling_target.worker.service_namespace

  target_tracking_scaling_policy_configuration {
    target_value       = 70
    scale_in_cooldown  = 300
    scale_out_cooldown = 60

    predefined_metric_specification {
      predefined_metric_type = "ECSServiceAverageCPUUtilization"
    }
  }
}

resource "aws_cloudwatch_metric_alarm" "api_cpu" {
  alarm_name        = "${local.name_prefix}-api-cpu-high"
  alarm_description = "API service CPU above 80% for 10 minutes"
  namespace         = "AWS/ECS"
  metric_name       = "CPUUtilization"
  dimensions = {
    ClusterName = aws_ecs_cluster.main.name
    ServiceName = aws_ecs_service.api.name
  }
  statistic           = "Average"
  period              = 300
  evaluation_periods  = 2
  threshold           = 80
  comparison_operator = "GreaterThanOrEqualToThreshold"
  treat_missing_data  = "notBreaching"
  alarm_actions       = [aws_sns_topic.alerts.arn]
  ok_actions          = [aws_sns_topic.alerts.arn]
}

# The memory alarm is the early warning for an OOM kill.
#
# The API task is 1,024 MiB (ADR-013), and the one path that used to be able
# to take it down was the statutory export - which loads a run's statements,
# its money lines with their traces and the frozen snapshot into memory. That
# path is now BOUNDED and refuses above the limit, so this alarm is the
# backstop: a task that dies for memory leaves a stopped task and a log, and
# the payroll run that asked for it fails with no explanation.
resource "aws_cloudwatch_metric_alarm" "api_memory" {
  alarm_name        = "${local.name_prefix}-api-memory-high"
  alarm_description = "API service memory above 90% for 10 minutes - the task is heading for an OOM kill"
  namespace         = "AWS/ECS"
  metric_name       = "MemoryUtilization"
  dimensions = {
    ClusterName = aws_ecs_cluster.main.name
    ServiceName = aws_ecs_service.api.name
  }
  statistic           = "Average"
  period              = 300
  evaluation_periods  = 2
  threshold           = 90
  comparison_operator = "GreaterThanOrEqualToThreshold"
  treat_missing_data  = "notBreaching"
  alarm_actions       = [aws_sns_topic.alerts.arn]
  ok_actions          = [aws_sns_topic.alerts.arn]
}

# ---------------------------------------------------------------------------
# The one-off database task.
#
# RDS has no public endpoint and the API image carries no db scripts, so the
# migrations, the app-role bootstrap, the RLS proof and the demo seed run as a
# one-off task INSIDE the private VPC: same subnets as the app, the PgBouncer
# security group (the only one the database accepts), the API's execution role
# for ECR pull + the database secrets + logs. It is never started as a
# service; the runbook runs it with aws ecs run-task and a command override.
# ---------------------------------------------------------------------------
resource "aws_ecs_task_definition" "db_tools" {
  family                   = "${local.name_prefix}-db-tools"
  requires_compatibilities = ["FARGATE"]
  network_mode             = "awsvpc"
  cpu                      = 256
  memory                   = 512
  execution_role_arn       = aws_iam_role.ecs_execution.arn

  container_definitions = jsonencode([
    {
      name      = "db-tools"
      image     = "${aws_ecr_repository.api.repository_url}:${var.db_tools_image_tag != "" ? var.db_tools_image_tag : var.image_tag}"
      essential = true

      environment = [
        { name = "NODE_ENV", value = "production" },
        { name = "PGSSLMODE", value = "require" },
      ]

      # Owner URL (master) for migrations and the RLS proof's owner connection;
      # the app role's password and the host/db so the task can build the DIRECT
      # app URL (APP_DATABASE_URL) inside the container - never in the task def.
      secrets = [
        { name = "DATABASE_URL", valueFrom = "${aws_secretsmanager_secret.database_direct_url.arn}:DIRECT_DATABASE_URL::" },
        # The app role's own direct URL (with the RDS root CA named, so the
        # certificate is verified). It lives in the secret rather than in a
        # command string because the URL contains `&`, which a shell would
        # split on - and because a password belongs in a secret.
        { name = "APP_DATABASE_URL", valueFrom = "${aws_secretsmanager_secret.database_url.arn}:APP_DATABASE_URL_DIRECT::" },
        { name = "DB_HOST", valueFrom = "${aws_secretsmanager_secret.database_direct_url.arn}:DB_HOST::" },
        { name = "DB_PORT", valueFrom = "${aws_secretsmanager_secret.database_direct_url.arn}:DB_PORT::" },
        { name = "DB_NAME", valueFrom = "${aws_secretsmanager_secret.database_direct_url.arn}:DB_NAME::" },
        { name = "DB_PASSWORD", valueFrom = "${aws_secretsmanager_secret.database_url.arn}:DB_PASSWORD::" },
        # The master credentials, so the restore drill can build an owner URL
        # for a RESTORED instance (whose host is passed as a run-task override).
        { name = "DB_USERNAME", valueFrom = "${aws_secretsmanager_secret.database_direct_url.arn}:DB_USERNAME::" },
        { name = "MASTER_PASSWORD", valueFrom = "${aws_secretsmanager_secret.database_direct_url.arn}:DB_PASSWORD::" },
        # Injected by ECS from Secrets Manager (execution role already grants both) so
        # one-off maintenance/probe scripts can sign session cookies and encrypt test
        # identifiers in memory — never passed through RunTask CLI overrides or CloudTrail.
        { name = "SESSION_SECRET", valueFrom = "${aws_secretsmanager_secret.session.arn}:SESSION_SECRET::" },
        { name = "HRMS_IDENTIFIER_ENCRYPTION_KEY", valueFrom = "${aws_secretsmanager_secret.identifier_encryption.arn}:HRMS_IDENTIFIER_ENCRYPTION_KEY::" },
      ]

      logConfiguration = {
        logDriver = "awslogs"
        options = {
          "awslogs-group"         = aws_cloudwatch_log_group.api.name
          "awslogs-region"        = var.aws_region
          "awslogs-stream-prefix" = "db-tools"
        }
      }
    }
  ])

  tags = local.tags
}
