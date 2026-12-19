# ---------------------------------------------------------------------------
# RDS PostgreSQL 17
#
# Single-AZ micro in dev/staging, Multi-AZ medium with PITR and deletion
# protection in prod. The app reaches it through PgBouncer only.
# ---------------------------------------------------------------------------

resource "aws_kms_key" "rds" {
  description             = "${local.name_prefix} RDS storage encryption"
  deletion_window_in_days = local.is_prod ? 30 : 7
  enable_key_rotation     = true
}

resource "aws_kms_alias" "rds" {
  name          = "alias/${local.name_prefix}-rds"
  target_key_id = aws_kms_key.rds.key_id
}

resource "aws_db_subnet_group" "main" {
  name        = "${local.name_prefix}-db-subnets"
  description = "Isolated database subnets for the HRMS PostgreSQL instance"
  subnet_ids  = aws_subnet.database[*].id
}

resource "aws_db_parameter_group" "main" {
  name        = "${local.name_prefix}-postgres17"
  family      = "postgres17"
  description = "HRMS PostgreSQL 17 parameters"

  # Slow query log for payroll debugging; anything above 500 ms is suspicious.
  parameter {
    name  = "log_min_duration_statement"
    value = "500"
  }

  # Payroll, statutory ids and payslips must never cross the wire in clear text.
  parameter {
    name         = "rds.force_ssl"
    value        = "1"
    apply_method = "pending-reboot"
  }

  # PgBouncer compatibility (transaction pooling):
  # - two-phase commit cannot work across pooled server connections, so
  #   prepared transactions are disabled to fail loudly instead of corrupting
  #   a payroll run;
  # - a transaction left open must be killed so session state (including
  #   SET LOCAL app.tenant_id) cannot outlive its transaction.
  parameter {
    name         = "max_prepared_transactions"
    value        = "0"
    apply_method = "pending-reboot"
  }

  parameter {
    name  = "idle_in_transaction_session_timeout"
    value = "60000"
  }

  parameter {
    name  = "statement_timeout"
    value = "120000"
  }

  parameter {
    name  = "log_checkpoints"
    value = "1"
  }

  parameter {
    name  = "log_lock_waits"
    value = "1"
  }

  parameter {
    name  = "log_temp_files"
    value = "1024"
  }
}

resource "aws_db_instance" "main" {
  identifier = "${local.name_prefix}-postgres"

  engine         = "postgres"
  engine_version = "17"
  instance_class = var.rds_instance_class

  db_name  = var.db_name
  username = var.db_master_username
  password = random_password.db_master.result

  allocated_storage     = var.rds_allocated_storage
  max_allocated_storage = var.rds_max_allocated_storage
  storage_type          = "gp3"
  storage_encrypted     = true
  kms_key_id            = aws_kms_key.rds.arn

  db_subnet_group_name = aws_db_subnet_group.main.name
  # TWO groups: the pooler's (the app role) and the api tasks' (the owner
  # pool and the rate-limit buckets). Adding a group to an RDS instance is an
  # in-place change - unlike the groups' own descriptions.
  vpc_security_group_ids = [aws_security_group.rds.id, aws_security_group.rds_api.id]
  parameter_group_name   = aws_db_parameter_group.main.name

  multi_az            = var.rds_multi_az
  publicly_accessible = false

  backup_retention_period = local.db_backup_retention # > 0 enables PITR
  backup_window           = "18:00-19:00"             # 23:30-00:30 IST
  maintenance_window      = "sun:19:30-sun:20:30"
  copy_tags_to_snapshot   = true

  performance_insights_enabled          = true
  performance_insights_retention_period = 7
  enabled_cloudwatch_logs_exports       = ["postgresql"]

  auto_minor_version_upgrade  = true
  allow_major_version_upgrade = false
  apply_immediately           = !local.is_prod

  deletion_protection       = local.is_prod
  skip_final_snapshot       = !local.is_prod
  final_snapshot_identifier = local.is_prod ? "${local.name_prefix}-final" : null

  tags = {
    Name = "${local.name_prefix}-postgres"
  }
}

resource "aws_cloudwatch_metric_alarm" "rds_cpu" {
  alarm_name          = "${local.name_prefix}-rds-cpu-high"
  alarm_description   = "RDS CPU above 80% for 10 minutes"
  namespace           = "AWS/RDS"
  metric_name         = "CPUUtilization"
  dimensions          = { DBInstanceIdentifier = aws_db_instance.main.identifier }
  statistic           = "Average"
  period              = 300
  evaluation_periods  = 2
  threshold           = 80
  comparison_operator = "GreaterThanOrEqualToThreshold"
  treat_missing_data  = "notBreaching"
  alarm_actions       = [aws_sns_topic.alerts.arn]
  ok_actions          = [aws_sns_topic.alerts.arn]
}

resource "aws_cloudwatch_metric_alarm" "rds_free_storage" {
  alarm_name          = "${local.name_prefix}-rds-free-storage-low"
  alarm_description   = "RDS free storage below 2 GiB"
  namespace           = "AWS/RDS"
  metric_name         = "FreeStorageSpace"
  dimensions          = { DBInstanceIdentifier = aws_db_instance.main.identifier }
  statistic           = "Average"
  period              = 300
  evaluation_periods  = 1
  threshold           = 2 * 1024 * 1024 * 1024
  comparison_operator = "LessThanThreshold"
  treat_missing_data  = "notBreaching"
  alarm_actions       = [aws_sns_topic.alerts.arn]
}
