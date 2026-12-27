# ---------------------------------------------------------------------------
# General
# ---------------------------------------------------------------------------

variable "aws_region" {
  description = "AWS region. Fixed to ap-south-1 (Mumbai) for DPDP data residency."
  type        = string
  default     = "ap-south-1"

  validation {
    condition     = var.aws_region == "ap-south-1"
    error_message = "aws_region must be ap-south-1: payroll data must stay in India (DPDP)."
  }
}

variable "project" {
  description = "Short project name used as a prefix for every resource name."
  type        = string
  default     = "hrms"

  validation {
    condition     = can(regex("^[a-z][a-z0-9-]{1,20}$", var.project))
    error_message = "project must be lowercase alphanumeric with dashes, starting with a letter (2-21 chars)."
  }
}

variable "environment" {
  description = "Deployment environment: dev, staging or prod. Drives sizing, retention and protection flags."
  type        = string

  validation {
    condition     = contains(["dev", "staging", "prod"], var.environment)
    error_message = "environment must be one of: dev, staging, prod."
  }
}

# ---------------------------------------------------------------------------
# Networking
# ---------------------------------------------------------------------------

variable "vpc_cidr" {
  description = "CIDR for the VPC. Subnets are carved out of it with cidrsubnet (/20 slices by default)."
  type        = string
  default     = "10.0.0.0/16"

  validation {
    condition     = can(cidrsubnet(var.vpc_cidr, 4, 5))
    error_message = "vpc_cidr must be a valid IPv4 CIDR large enough for the public, private and database /20 subnets."
  }
}

# ---------------------------------------------------------------------------
# Domain, ALB and TLS
# ---------------------------------------------------------------------------

variable "domain_name" {
  description = "Public DNS name the SPA is served from, e.g. hrms.example.com (no scheme, no trailing slash)."
  type        = string

  validation {
    condition     = can(regex("^[a-zA-Z0-9]([a-zA-Z0-9-]*[a-zA-Z0-9])?(\\.[a-zA-Z0-9]([a-zA-Z0-9-]*[a-zA-Z0-9])?)+$", var.domain_name))
    error_message = "domain_name must be a bare DNS name such as hrms.example.com (no https:// prefix)."
  }
}

variable "certificate_arn" {
  description = "ACM certificate ARN for the ALB HTTPS listener. Must be in ap-south-1. Leave empty for HTTP-only local/dev testing."
  type        = string
  default     = ""

  validation {
    condition     = var.certificate_arn == "" || can(regex("^arn:aws:acm:ap-south-1:[0-9]{12}:certificate/[A-Za-z0-9-]+$", var.certificate_arn))
    error_message = "certificate_arn must be empty or an ACM certificate ARN in ap-south-1."
  }
}

variable "app_origin" {
  description = "Browser origin allowed to call S3 CORS and the Cognito app client, e.g. https://hrms.example.com. Defaults to https://<domain_name>."
  type        = string
  default     = ""

  validation {
    condition     = var.app_origin == "" || can(regex("^https?://[^\\s]+$", var.app_origin))
    error_message = "app_origin must be empty or an origin such as https://hrms.example.com."
  }
}

# ---------------------------------------------------------------------------
# Container images and compute sizing
# ---------------------------------------------------------------------------

variable "image_tag" {
  description = "Immutable tag of the API/worker image in ECR. Push the image before applying (see infra/README.md bootstrap order)."
  type        = string
  default     = "v1"

  validation {
    condition     = length(var.image_tag) > 0 && var.image_tag != "latest"
    error_message = "image_tag must be a concrete immutable tag; the ECR repository rejects mutable 'latest'."
  }
}

variable "db_tools_image_tag" {
  description = "Tag of the db-tools image in the API repository (db/scripts: migrations, app-role bootstrap, RLS proof, demo seed). It runs as a one-off ECS task inside the VPC because RDS has no public endpoint. Empty falls back to image_tag."
  type        = string
  default     = ""
}

variable "api_container_port" {
  description = "Port the NestJS API listens on inside the container; used by the ALB target group too."
  type        = number
  default     = 3000

  validation {
    condition     = var.api_container_port > 0 && var.api_container_port < 65536
    error_message = "api_container_port must be a valid TCP port (1-65535)."
  }
}

variable "worker_command" {
  description = "Command that turns the shared API image into the worker process."
  type        = list(string)
  default     = ["node", "dist/worker.js"]
}

variable "pgbouncer_image" {
  description = "PgBouncer container image (Docker Hub or ECR public). Pin a concrete tag in real environments."
  type        = string
  default     = "edoburu/pgbouncer:latest"
}

variable "task_cpu" {
  description = "Fargate CPU units for the api and worker tasks (512 = 0.5 vCPU)."
  type        = number
  default     = 512

  validation {
    condition     = contains([256, 512, 1024, 2048, 4096], var.task_cpu)
    error_message = "task_cpu must be a valid Fargate CPU value: 256, 512, 1024, 2048 or 4096."
  }
}

variable "task_memory" {
  description = "Fargate memory (MiB) for the api and worker tasks. Must be a valid Fargate cpu/memory combination (512 CPU supports 1024-4096)."
  type        = number
  default     = 1024
}

variable "pgbouncer_cpu" {
  description = "Fargate CPU units for the PgBouncer task."
  type        = number
  default     = 256

  validation {
    condition     = contains([256, 512, 1024], var.pgbouncer_cpu)
    error_message = "pgbouncer_cpu must be 256, 512 or 1024."
  }
}

variable "pgbouncer_memory" {
  description = "Fargate memory (MiB) for the PgBouncer task."
  type        = number
  default     = 512
}

variable "api_desired_count" {
  description = "Baseline API task count. Autoscaling never drops below 1 (no scale-to-zero)."
  type        = number
  default     = 1
}

variable "api_max_capacity" {
  description = "Maximum API tasks under CPU target tracking."
  type        = number
  default     = 4
}

variable "worker_desired_count" {
  description = "Baseline worker task count."
  type        = number
  default     = 1
}

variable "worker_max_capacity" {
  description = "Maximum worker tasks under CPU target tracking."
  type        = number
  default     = 2
}

variable "rate_limit_pool_max" {
  description = "Per-task direct owner pool size for the single-statement rate limiter (kept small to protect RDS max_connections)."

  type    = number
  default = 4

  validation {
    condition     = var.rate_limit_pool_max >= 1 && var.rate_limit_pool_max <= 32 && floor(var.rate_limit_pool_max) == var.rate_limit_pool_max
    error_message = "rate_limit_pool_max must be an integer between 1 and 32."
  }
}

variable "pgbouncer_default_pool_size" {
  description = "PgBouncer server-side connections per database/user pair."
  type        = number
  default     = 20
}

variable "pgbouncer_max_client_conn" {
  description = "Maximum client connections PgBouncer accepts from the api/worker tasks."
  type        = number
  default     = 200
}

# ---------------------------------------------------------------------------
# RDS
# ---------------------------------------------------------------------------

variable "rds_instance_class" {
  description = "RDS instance class: db.t4g.micro for the pilot (minimum cost), db.t4g.medium once client data and growth demand it."
  type        = string
  default     = "db.t4g.micro"

  validation {
    condition     = can(regex("^db\\.[a-z0-9]+\\.[a-z0-9]+$", var.rds_instance_class))
    error_message = "rds_instance_class must look like db.t4g.micro."
  }
}

variable "rds_allocated_storage" {
  description = "Initial RDS gp3 storage in GiB."
  type        = number
  default     = 20

  validation {
    condition     = var.rds_allocated_storage >= 20
    error_message = "RDS requires at least 20 GiB of allocated storage."
  }
}

variable "rds_max_allocated_storage" {
  description = "Storage autoscaling ceiling in GiB (0 disables autoscaling)."
  type        = number
  default     = 100
}

variable "rds_multi_az" {
  description = "Multi-AZ for the database. OFF for the pilot (a standby replica roughly doubles the database cost); turn on when client data or a contractual availability target demands it."
  type        = bool
  default     = false
}

variable "db_backup_retention_days" {
  description = "Automated backup retention (PITR window) in days. 7 is the pilot minimum; 30 once the pilot is live. NOTE: a FREE-TIER AWS account refuses more than 1 day (FreeTierRestrictionError), so a free-tier pilot uses 1 - which still gives a PITR window, but a short one. Raise it as soon as the account is upgraded."
  type        = number
  default     = 7

  validation {
    condition     = var.db_backup_retention_days >= 1 && var.db_backup_retention_days <= 35
    error_message = "db_backup_retention_days must be between 1 and 35 (0 disables PITR entirely)."
  }
}

variable "enable_interface_endpoints" {
  description = "Create interface VPC endpoints for ECR and Secrets Manager. Each costs about USD 22 per AZ per month, so the pilot uses the NAT gateway instead (the S3 gateway endpoint stays — it is free)."
  type        = bool
  default     = false
}

variable "worker_use_spot" {
  description = "Run the worker on FARGATE_SPOT. Safe because a payroll run is leased and resumable (ADR-006): an interrupted task is re-claimed and continues from its last checkpoint."
  type        = bool
  default     = true
}

variable "db_name" {
  description = "Initial PostgreSQL database name."
  type        = string
  default     = "hrms"

  validation {
    condition     = can(regex("^[a-z][a-z0-9_]{0,62}$", var.db_name))
    error_message = "db_name must be a lowercase PostgreSQL identifier."
  }
}

variable "db_master_username" {
  description = "RDS master user. Used for migrations and the one-time app-role bootstrap."
  type        = string
  default     = "hrms_admin"
}

variable "db_app_username" {
  description = "Least-privilege application role PgBouncer connects as. Created once after the first apply."
  type        = string
  default     = "hrms_app"
}

# ---------------------------------------------------------------------------
# Observability, Cognito and WAF
# ---------------------------------------------------------------------------

variable "log_retention_days" {
  description = "CloudWatch log retention in days (14 for the pilot, 30/90 later)."
  type        = number
  default     = 14

  validation {
    condition     = contains([1, 3, 5, 7, 14, 30, 60, 90, 120, 150, 180, 365, 400, 545, 731, 1096, 1827, 2192, 2557, 2922, 3288, 3653], var.log_retention_days)
    error_message = "log_retention_days must be a value supported by CloudWatch Logs (e.g. 30, 90, 365)."
  }
}

variable "use_cloudfront" {
  description = "Put a free CloudFront HTTPS hostname in front of the load balancer. Off by default: in production the app is served on the client's own domain, and the WAF stays on the ALB."
  type        = bool
  default     = false
}

variable "cloudfront_aliases" {
  description = "Optional custom domain aliases (CNAMEs) attached to the CloudFront distribution, e.g. [\"hrlance.in\"]. Empty keeps the default CloudFront-only hostname."
  type        = list(string)
  default     = []

  validation {
    condition     = alltrue([for d in var.cloudfront_aliases : can(regex("^[a-zA-Z0-9]([a-zA-Z0-9-]*[a-zA-Z0-9])?(\\.[a-zA-Z0-9]([a-zA-Z0-9-]*[a-zA-Z0-9])?)+$", d))])
    error_message = "cloudfront_aliases entries must be bare DNS names (no scheme, no wildcard required here)."
  }
}

variable "cloudfront_certificate_arn" {
  description = "Optional ACM certificate ARN for CloudFront viewer TLS (must be in us-east-1). Empty uses the default *.cloudfront.net certificate."
  type        = string
  default     = ""

  validation {
    condition     = var.cloudfront_certificate_arn == "" || can(regex("^arn:aws:acm:us-east-1:[0-9]{12}:certificate/[A-Za-z0-9-]+$", var.cloudfront_certificate_arn))
    error_message = "cloudfront_certificate_arn must be empty or an ACM certificate ARN in us-east-1."
  }
}

variable "alarm_email" {
  description = "Email subscribed to the CloudWatch alarm SNS topic. Empty disables the subscription (alarms still fire into the topic)."
  type        = string
  default     = ""
}

variable "cognito_domain_prefix" {
  description = "Cognito hosted UI domain prefix (globally unique). Defaults to hrms-<env>-<account id>."
  type        = string
  default     = ""

  validation {
    condition     = var.cognito_domain_prefix == "" || can(regex("^[a-z0-9][a-z0-9-]{1,61}[a-z0-9]$", var.cognito_domain_prefix))
    error_message = "cognito_domain_prefix must be lowercase alphanumeric with dashes (3-63 chars)."
  }
}

variable "waf_rate_limit" {
  description = "WAF rate-based rule limit: requests per IP per 5-minute window before blocking."
  type        = number
  default     = 2000

  validation {
    condition     = var.waf_rate_limit >= 100 && var.waf_rate_limit <= 2000000000
    error_message = "waf_rate_limit must be between 100 and 2,000,000,000."
  }
}

variable "cors_origins" {
  description = "Comma-separated list of allowed browser origins for the API (CORS_ORIGINS). Never a wildcard."
  type        = string
  default     = ""
}

variable "api_pool_max" {
  description = <<-EOT
    Application-side connection pool size. The API sits in front of PgBouncer in
    transaction mode, so this pool multiplexes onto PgBouncer's backend pool: a
    pool larger than PgBouncer's default_pool_size keeps PgBouncer busy, and a
    pool smaller than it wastes backends. The load test showed the pool being
    the queue (p95 seconds) with 10 connections against 300 users.
  EOT
  type        = number
  default     = 50
}

# ---------------------------------------------------------------------------
# Web app (Next.js)
# ---------------------------------------------------------------------------

variable "web_container_port" {
  description = "Port the Next.js web app listens on inside the container; used by the ALB target group too."
  type        = number
  default     = 3001

  validation {
    condition     = var.web_container_port > 0 && var.web_container_port < 65536
    error_message = "web_container_port must be a valid TCP port (1-65535)."
  }
}

variable "web_image_tag" {
  description = "Immutable tag of the web image in ECR. Push the image before applying."
  type        = string
  default     = "v1"

  validation {
    condition     = length(var.web_image_tag) > 0 && var.web_image_tag != "latest"
    error_message = "web_image_tag must be a concrete immutable tag."
  }
}

variable "web_task_cpu" {
  description = "Fargate CPU units for the web tasks (512 = 0.5 vCPU)."
  type        = number
  default     = 512

  validation {
    condition     = contains([256, 512, 1024, 2048, 4096], var.web_task_cpu)
    error_message = "web_task_cpu must be a valid Fargate CPU value."
  }
}

variable "web_task_memory" {
  description = "Fargate memory (MiB) for the web tasks."
  type        = number
  default     = 1024
}

variable "web_desired_count" {
  description = "Baseline web task count. Autoscaling never drops below 1."
  type        = number
  default     = 1
}

variable "web_max_capacity" {
  description = "Maximum web tasks under CPU target tracking."
  type        = number
  default     = 2
}

variable "api_public_base_url" {
  description = "Public base URL of the API the browser calls, e.g. https://api.hrms.example.com. Empty derives https://api.<domain_name> (or http in dev without a certificate)."
  type        = string
  default     = ""

  validation {
    condition     = var.api_public_base_url == "" || can(regex("^https?://[^\\s]+$", var.api_public_base_url))
    error_message = "api_public_base_url must be empty or an origin such as https://api.hrms.example.com."
  }
}

