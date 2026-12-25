# ClamAV malware scanning service for document uploads.
#
# Why a dedicated ECS service instead of a sidecar: clamd loads ~1.5-2 GB of
# signature database into RAM and runs freshclam updates in the background;
# giving it its own task (cpu 1024 / memory 4096) keeps that memory pressure
# away from API tasks and gives Cloud Map a stable internal DNS name.
#
# Exposure: no public IP, no load balancer, no task role credentials at all.
# Port 3310 accepts TCP only from the API security group. Only freshclam's
# outbound HTTPS signature downloads traverse the NAT gateway.

variable "clamav_image_tag" {
  description = "Tag of the mirrored ClamAV image in our private IMMUTABLE ECR repository (never latest)."
  type        = string
  default     = "1.4.3"
}

variable "clamav_enabled" {
  description = "Wire CLAMAV_HOST/CLAMAV_PORT on the API task definition to the internal ClamAV service."
  type        = bool
  default     = false
}

variable "virus_scan_required" {
  description = "Set VIRUS_SCAN_REQUIRED=true on the API so uploads fail closed when ClamAV cannot scan. Enable only after in-VPC EICAR proof."
  type        = bool
  default     = false
}

locals {
  clamav_host = "clamd.${aws_service_discovery_private_dns_namespace.internal.name}"

  clamav_api_environment = var.clamav_enabled ? [
    { name = "CLAMAV_HOST", value = local.clamav_host },
    { name = "CLAMAV_PORT", value = "3310" },
    { name = "CLAMAV_TIMEOUT_MS", value = "30000" },
    { name = "VIRUS_SCAN_REQUIRED", value = var.virus_scan_required ? "true" : "false" },
  ] : []
}

resource "aws_ecr_repository" "clamav" {
  name                 = "${local.name_prefix}-clamav"
  image_tag_mutability = "IMMUTABLE"

  image_scanning_configuration {
    scan_on_push = true
  }

  encryption_configuration {
    encryption_type = "AES256"
  }
}

resource "aws_ecr_lifecycle_policy" "clamav" {
  repository = aws_ecr_repository.clamav.name

  policy = jsonencode({
    rules = [
      {
        rulePriority = 1
        description  = "Keep only the last 5 images"
        selection = {
          tagStatus   = "any"
          countType   = "imageCountMoreThan"
          countNumber = 5
        }
        action = {
          type = "expire"
        }
      },
    ]
  })
}

resource "aws_cloudwatch_log_group" "clamav" {
  name              = "/ecs/${local.name_prefix}/clamav"
  retention_in_days = var.log_retention_days
}

resource "aws_security_group" "clamav" {
  name        = "${local.name_prefix}-clamav-sg"
  description = "ClamAV daemon: 3310 from API tasks only, outbound HTTPS for freshclam"
  vpc_id      = aws_vpc.main.id

  ingress {
    description     = "clamd TCP INSTREAM from API tasks only"
    from_port       = 3310
    to_port         = 3310
    protocol        = "tcp"
    security_groups = [aws_security_group.api.id]
  }

  egress {
    description = "freshclam HTTPS updates via NAT, ECR/VPC endpoints, DNS"
    from_port   = 0
    to_port     = 0
    protocol    = "-1"
    cidr_blocks = ["0.0.0.0/0"]
  }
}

resource "aws_service_discovery_service" "clamav" {
  name = "clamd"

  dns_config {
    namespace_id = aws_service_discovery_private_dns_namespace.internal.id

    dns_records {
      ttl  = 10
      type = "A"
    }

    routing_policy = "MULTIVALUE"
  }

  health_check_custom_config {
    failure_threshold = 1
  }
}

resource "aws_ecs_task_definition" "clamav" {
  family                   = "${local.name_prefix}-clamav"
  requires_compatibilities = ["FARGATE"]
  network_mode             = "awsvpc"
  cpu                      = 1024
  memory                   = 4096
  execution_role_arn       = aws_iam_role.ecs_execution.arn
  # No task_role_arn: clamd and freshclam need zero AWS API credentials.

  container_definitions = jsonencode([
    {
      name      = "clamav"
      image     = "${aws_ecr_repository.clamav.repository_url}:${var.clamav_image_tag}"
      essential = true
      cpu       = 1024
      memory    = 4096

      portMappings = [
        {
          containerPort = 3310
          hostPort      = 3310
          protocol      = "tcp"
        },
      ]

      environment = [
        # Bind clamd on TCP 3310 on all task interfaces (SG restricts to API SG).
        { name = "CLAMD_CONF_TCPAddr", value = "0.0.0.0" },
        # 25M stream cap is above the API's 10 MB upload limit (MAX_UPLOAD_BYTES).
        { name = "CLAMD_CONF_StreamMaxLength", value = "25M" },
        # Check for signature updates hourly (12x/day is official image max recommended).
        { name = "FRESHCLAM_CHECKS", value = "12" },
      ]

      logConfiguration = {
        logDriver = "awslogs"
        options = {
          "awslogs-group"         = aws_cloudwatch_log_group.clamav.name
          "awslogs-region"        = var.aws_region
          "awslogs-stream-prefix" = "clamav"
        }
      }

      healthCheck = {
        command     = ["CMD-SHELL", "clamdcheck.sh || exit 1"]
        interval    = 30
        timeout     = 10
        retries     = 6
        startPeriod = 240
      }
    },
  ])
}

resource "aws_ecs_service" "clamav" {
  name            = "clamav"
  cluster         = aws_ecs_cluster.main.id
  task_definition = aws_ecs_task_definition.clamav.arn
  desired_count   = 1
  launch_type     = "FARGATE"

  deployment_circuit_breaker {
    enable   = true
    rollback = true
  }

  network_configuration {
    subnets          = aws_subnet.private[*].id
    security_groups  = [aws_security_group.clamav.id]
    assign_public_ip = false
  }

  service_registries {
    registry_arn = aws_service_discovery_service.clamav.arn
  }
}

# With VIRUS_SCAN_REQUIRED=true, uploads fail closed if clamd is down — so a
# dead or unscheduled clamd must page immediately rather than silently block HR.
resource "aws_cloudwatch_metric_alarm" "clamav_down" {
  alarm_name        = "${local.name_prefix}-clamav-running-tasks-low"
  alarm_description = "ClamAV service has fewer than 1 running task for 3 minutes - virus scanning is fail-closed"
  namespace         = "AWS/ECS"
  metric_name       = "RunningTaskCount"
  dimensions = {
    ClusterName = aws_ecs_cluster.main.name
    ServiceName = aws_ecs_service.clamav.name
  }
  statistic           = "Minimum"
  period              = 60
  evaluation_periods  = 3
  threshold           = 1
  comparison_operator = "LessThanThreshold"
  treat_missing_data  = "breaching"
  alarm_actions       = [aws_sns_topic.alerts.arn]
  ok_actions          = [aws_sns_topic.alerts.arn]
}
