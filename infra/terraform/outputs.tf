output "alb_dns_name" {
  description = "Public DNS name of the ALB (point your ACM-validated domain here with a CNAME)."
  value       = aws_lb.app.dns_name
}

output "alb_zone_id" {
  description = "ALB hosted zone id, for creating the DNS CNAME/alias."
  value       = aws_lb.app.zone_id
}

output "rds_endpoint" {
  description = "PostgreSQL endpoint (host:port). Reachable only from PgBouncer inside the VPC."
  value       = aws_db_instance.main.endpoint
}

output "ecr_repository_url" {
  description = "ECR repository for the API image (the worker reuses it)."
  value       = aws_ecr_repository.api.repository_url
}

output "ecr_web_repository_url" {
  description = "ECR repository for the web image."
  value       = aws_ecr_repository.web.repository_url
}

output "cognito_user_pool_id" {
  description = "Cognito user pool id."
  value       = aws_cognito_user_pool.main.id
}

output "cognito_user_pool_client_id" {
  description = "Cognito SPA app client id (public client, no secret, PKCE)."
  value       = aws_cognito_user_pool_client.spa.id
}

output "cognito_domain" {
  description = "Cognito hosted UI domain."
  value       = "https://${aws_cognito_user_pool_domain.main.domain}.auth.${var.aws_region}.amazoncognito.com"
}

output "s3_bucket_name" {
  description = "Private documents bucket (payslips, exports, rule-packs)."
  value       = aws_s3_bucket.documents.bucket
}

output "database_url_secret_arn" {
  description = "Secrets Manager ARN for DATABASE_URL (through PgBouncer)."
  value       = aws_secretsmanager_secret.database_url.arn
}

output "database_direct_url_secret_arn" {
  description = "Secrets Manager ARN for DIRECT_DATABASE_URL and master credentials."
  value       = aws_secretsmanager_secret.database_direct_url.arn
}

output "pgbouncer_host" {
  description = "Internal Cloud Map name for PgBouncer."
  value       = local.pgbouncer_host
}

output "waf_web_acl_arn" {
  description = "WAF web ACL attached to the ALB."
  value       = aws_wafv2_web_acl.app.arn
}

output "api_log_group_name" {
  description = "CloudWatch log group for the API container."
  value       = aws_cloudwatch_log_group.api.name
}

output "cloudfront_domain_name" {
  description = "The free HTTPS hostname, when use_cloudfront is on. Empty otherwise."
  value       = var.use_cloudfront ? aws_cloudfront_distribution.app[0].domain_name : ""
}

output "ecs_cluster_name" {
  description = "ECS cluster name (for run-task and service checks)."
  value       = aws_ecs_cluster.main.name
}

output "private_subnet_ids" {
  description = "Private subnets for one-off tasks (db tools)."
  value       = aws_subnet.private[*].id
}

output "pgbouncer_security_group_id" {
  description = "The security group the database accepts connections from (attach it to the db-tools one-off task)."
  value       = aws_security_group.pgbouncer.id
}

output "db_tools_task_definition_arn" {
  description = "One-off database tools task definition (migrations, app-role bootstrap, RLS proof, demo seed)."
  value       = aws_ecs_task_definition.db_tools.arn
}

output "rds_instance_identifier" {
  description = "The live database's instance identifier (for snapshots and the restore drill)."
  value       = aws_db_instance.main.identifier
}

output "db_subnet_group_name" {
  description = "Subnet group a restored instance joins (the restore drill restores into it)."
  value       = aws_db_subnet_group.main.name
}

output "rds_security_group_id" {
  description = "The database's security group (a restored instance gets it; only PgBouncer may connect)."
  value       = aws_security_group.rds.id
}

output "db_parameter_group_name" {
  description = "The parameter group (force_ssl) a restored instance should use."
  value       = aws_db_parameter_group.main.name
}
