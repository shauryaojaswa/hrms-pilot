# ---------------------------------------------------------------------------
# Secrets Manager + generated database credentials
#
# Three secrets:
#   database-url        -> what the app uses (through PgBouncer)
#   database-direct-url -> what migrations/admin tooling uses (direct to RDS)
#   session-secret      -> the key that signs the session cookie
#
# The session secret must be stable across task restarts and readable by the
# API only: a task that signs with a different key cannot read a session
# another task created, and every user would be signed out at random.
#
# The execution role may read exactly these ARNs (see iam.tf).
# ---------------------------------------------------------------------------


resource "random_password" "identifier_encryption" {
  length  = 64
  special = false
}

resource "aws_secretsmanager_secret" "identifier_encryption" {
  name                    = "${local.name_prefix}/identifier-encryption-key"
  description             = "Key that encrypts the statutory identifiers at rest (HRMS_IDENTIFIER_ENCRYPTION_KEY)"
  recovery_window_in_days = local.is_prod ? 30 : 0
}

resource "aws_secretsmanager_secret_version" "identifier_encryption" {
  secret_id = aws_secretsmanager_secret.identifier_encryption.id

  secret_string = jsonencode({
    HRMS_IDENTIFIER_ENCRYPTION_KEY = random_password.identifier_encryption.result
  })
}

resource "random_password" "session" {
  length  = 64
  special = false
}

resource "aws_secretsmanager_secret" "session" {
  name                    = "${local.name_prefix}/session-secret"
  description             = "Key that signs the HRMS session cookie (SESSION_SECRET)"
  recovery_window_in_days = local.is_prod ? 30 : 0
}

resource "aws_secretsmanager_secret_version" "session" {
  secret_id = aws_secretsmanager_secret.session.id

  secret_string = jsonencode({
    SESSION_SECRET = random_password.session.result
  })
}

resource "random_password" "db_master" {
  length  = 40
  special = false
}

resource "random_password" "db_app" {
  length  = 40
  special = false
}

resource "aws_secretsmanager_secret" "database_url" {
  name                    = "${local.name_prefix}/database-url"
  description             = "Application DATABASE_URL (PgBouncer, transaction pooling) and the app role password"
  recovery_window_in_days = local.is_prod ? 30 : 0
}

resource "aws_secretsmanager_secret_version" "database_url" {
  secret_id = aws_secretsmanager_secret.database_url.id

  secret_string = jsonencode({
    DATABASE_URL   = "postgresql://${var.db_app_username}:${random_password.db_app.result}@${local.pgbouncer_host}:${local.pgbouncer_port}/${var.db_name}?sslmode=disable"
    DB_PASSWORD    = random_password.db_app.result
    PGBOUNCER_HOST = local.pgbouncer_host
    PGBOUNCER_PORT = local.pgbouncer_port
  })
}

resource "aws_secretsmanager_secret" "database_direct_url" {
  name                    = "${local.name_prefix}/database-direct-url"
  description             = "Direct RDS URL and master credentials for migrations and one-time role bootstrap"
  recovery_window_in_days = local.is_prod ? 30 : 0
}

resource "aws_secretsmanager_secret_version" "database_direct_url" {
  secret_id = aws_secretsmanager_secret.database_direct_url.id

  # The direct URL carries the RDS root CA.
  #
  # `pg` 8.23 verifies the server's certificate chain even for
  # `sslmode=require`, and RDS is signed by Amazon's own root CA - which is
  # not in Node's trust store. Without `sslrootcert` the deployed migration
  # task failed with SELF_SIGNED_CERT_IN_CHAIN (the wire was encrypted; the
  # verification had nowhere to find the root). The bundle is copied into
  # the images at this path - see certs/README.md.
  #
  # The hostname is the RDS endpoint, and the RDS certificate carries it, so
  # `verify-full` (chain AND identity) is used rather than `require`.
  secret_string = jsonencode({
    DIRECT_DATABASE_URL = "postgresql://${var.db_master_username}:${random_password.db_master.result}@${aws_db_instance.main.address}:5432/${var.db_name}?sslmode=verify-full&sslrootcert=/etc/ssl/certs/rds-ap-south-1-bundle.pem"
    DB_HOST             = aws_db_instance.main.address
    DB_PORT             = 5432
    DB_NAME             = var.db_name
    DB_USERNAME         = var.db_master_username
    DB_PASSWORD         = random_password.db_master.result
  })
}
