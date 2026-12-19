# ---------------------------------------------------------------------------
# VPC, subnets and routing
#
# Design: 2 AZs, one shared NAT gateway (cost discipline), interface endpoints
# for the AWS APIs the tasks call most. See the "Egress" note in
# infra/README.md for why NAT and endpoints coexist.
# ---------------------------------------------------------------------------

resource "aws_vpc" "main" {
  cidr_block           = var.vpc_cidr
  enable_dns_support   = true
  enable_dns_hostnames = true

  tags = {
    Name = "${local.name_prefix}-vpc"
  }
}

resource "aws_internet_gateway" "main" {
  vpc_id = aws_vpc.main.id

  tags = {
    Name = "${local.name_prefix}-igw"
  }
}

# public: ALB + the single NAT gateway
resource "aws_subnet" "public" {
  count = 2

  vpc_id                  = aws_vpc.main.id
  cidr_block              = cidrsubnet(var.vpc_cidr, 4, count.index)
  availability_zone       = local.azs[count.index]
  map_public_ip_on_launch = false

  tags = {
    Name = "${local.name_prefix}-public-${count.index + 1}"
    Tier = "public"
  }
}

# private: ECS tasks (api, worker, pgbouncer) and the interface endpoints
resource "aws_subnet" "private" {
  count = 2

  vpc_id            = aws_vpc.main.id
  cidr_block        = cidrsubnet(var.vpc_cidr, 4, count.index + 2)
  availability_zone = local.azs[count.index]

  tags = {
    Name = "${local.name_prefix}-private-${count.index + 1}"
    Tier = "private"
  }
}

# database: RDS only, no internet route at all
resource "aws_subnet" "database" {
  count = 2

  vpc_id            = aws_vpc.main.id
  cidr_block        = cidrsubnet(var.vpc_cidr, 4, count.index + 4)
  availability_zone = local.azs[count.index]

  tags = {
    Name = "${local.name_prefix}-db-${count.index + 1}"
    Tier = "database"
  }
}

resource "aws_route_table" "public" {
  vpc_id = aws_vpc.main.id

  tags = {
    Name = "${local.name_prefix}-public-rt"
  }
}

resource "aws_route" "public_internet" {
  route_table_id         = aws_route_table.public.id
  destination_cidr_block = "0.0.0.0/0"
  gateway_id             = aws_internet_gateway.main.id
}

resource "aws_route_table_association" "public" {
  count = 2

  subnet_id      = aws_subnet.public[count.index].id
  route_table_id = aws_route_table.public.id
}

# One NAT gateway for both AZs. A NAT per AZ would double the fixed hourly
# cost for a workload whose availability comes from the ALB and RDS Multi-AZ,
# not from the NAT.
resource "aws_eip" "nat" {
  domain = "vpc"

  tags = {
    Name = "${local.name_prefix}-nat-eip"
  }

  depends_on = [aws_internet_gateway.main]
}

resource "aws_nat_gateway" "main" {
  allocation_id = aws_eip.nat.id
  subnet_id     = aws_subnet.public[0].id

  tags = {
    Name = "${local.name_prefix}-nat"
  }

  depends_on = [aws_internet_gateway.main]
}

resource "aws_route_table" "private" {
  vpc_id = aws_vpc.main.id

  tags = {
    Name = "${local.name_prefix}-private-rt"
  }
}

resource "aws_route" "private_nat" {
  route_table_id         = aws_route_table.private.id
  destination_cidr_block = "0.0.0.0/0"
  nat_gateway_id         = aws_nat_gateway.main.id
}

resource "aws_route_table_association" "private" {
  count = 2

  subnet_id      = aws_subnet.private[count.index].id
  route_table_id = aws_route_table.private.id
}

# The database subnets get an isolated route table: RDS has no reason to reach
# the internet or the NAT, and an isolated table makes that explicit.
resource "aws_route_table" "database" {
  vpc_id = aws_vpc.main.id

  tags = {
    Name = "${local.name_prefix}-db-rt"
  }
}

resource "aws_route_table_association" "database" {
  count = 2

  subnet_id      = aws_subnet.database[count.index].id
  route_table_id = aws_route_table.database.id
}

# ---------------------------------------------------------------------------
# VPC endpoints
#
# S3 is a free gateway endpoint (route table entry) so ECR layer pulls and
# payslip uploads never touch the NAT data path. ECR api/dkr and Secrets
# Manager are interface endpoints because they are hit on every task start.
# CloudWatch Logs deliberately stays on the NAT: log volume is tiny, and a
# fourth interface endpoint costs more than it saves at this scale.
# ---------------------------------------------------------------------------

resource "aws_vpc_endpoint" "s3" {
  vpc_id            = aws_vpc.main.id
  service_name      = "com.amazonaws.${var.aws_region}.s3"
  vpc_endpoint_type = "Gateway"
  route_table_ids   = [aws_route_table.private.id]

  tags = {
    Name = "${local.name_prefix}-s3-gateway"
  }
}

resource "aws_vpc_endpoint" "interface" {
  # Optional: each interface endpoint costs about USD 22 per AZ per month. The
  # pilot routes ECR and Secrets Manager traffic through the NAT gateway; the S3
  # gateway endpoint above is free and stays.
  for_each = var.enable_interface_endpoints ? toset(["ecr.api", "ecr.dkr", "secretsmanager"]) : toset([])

  vpc_id              = aws_vpc.main.id
  service_name        = "com.amazonaws.${var.aws_region}.${each.key}"
  vpc_endpoint_type   = "Interface"
  subnet_ids          = aws_subnet.private[*].id
  security_group_ids  = [aws_security_group.vpc_endpoints.id]
  private_dns_enabled = true

  tags = {
    Name = "${local.name_prefix}-${replace(each.key, ".", "-")}"
  }
}

# ---------------------------------------------------------------------------
# Security groups
#
# Egress is left open on the task groups (they need NAT for public images and
# external APIs, and endpoints for AWS APIs); all ingress is pinned to a
# specific source group.
# ---------------------------------------------------------------------------

resource "aws_security_group" "alb" {
  name        = "${local.name_prefix}-alb-sg"
  description = "Public ALB: 80/443 from the internet, egress to the api tasks"
  vpc_id      = aws_vpc.main.id

  ingress {
    description = "HTTP (redirects to HTTPS)"
    from_port   = 80
    to_port     = 80
    protocol    = "tcp"
    cidr_blocks = ["0.0.0.0/0"]
  }

  ingress {
    description = "HTTPS"
    from_port   = 443
    to_port     = 443
    protocol    = "tcp"
    cidr_blocks = ["0.0.0.0/0"]
  }

  egress {
    description = "To api tasks and the internet for health checks"
    from_port   = 0
    to_port     = 0
    protocol    = "-1"
    cidr_blocks = ["0.0.0.0/0"]
  }

  tags = {
    Name = "${local.name_prefix}-alb-sg"
  }
}

resource "aws_security_group" "api" {
  name        = "${local.name_prefix}-api-sg"
  description = "NestJS api tasks: only the ALB may connect"
  vpc_id      = aws_vpc.main.id

  ingress {
    description     = "HTTP from the ALB"
    from_port       = var.api_container_port
    to_port         = var.api_container_port
    protocol        = "tcp"
    security_groups = [aws_security_group.alb.id]
  }

  egress {
    description = "PgBouncer, VPC endpoints, NAT egress"
    from_port   = 0
    to_port     = 0
    protocol    = "-1"
    cidr_blocks = ["0.0.0.0/0"]
  }

  tags = {
    Name = "${local.name_prefix}-api-sg"
  }
}

resource "aws_security_group" "worker" {
  name        = "${local.name_prefix}-worker-sg"
  description = "Worker tasks: no inbound traffic"
  vpc_id      = aws_vpc.main.id

  egress {
    description = "PgBouncer, VPC endpoints, NAT egress"
    from_port   = 0
    to_port     = 0
    protocol    = "-1"
    cidr_blocks = ["0.0.0.0/0"]
  }

  tags = {
    Name = "${local.name_prefix}-worker-sg"
  }
}

resource "aws_security_group" "web" {
  name        = "${local.name_prefix}-web-sg"
  description = "Next.js web tasks: only the ALB may connect"
  vpc_id      = aws_vpc.main.id

  ingress {
    description     = "HTTP from the ALB"
    from_port       = var.web_container_port
    to_port         = var.web_container_port
    protocol        = "tcp"
    security_groups = [aws_security_group.alb.id]
  }

  egress {
    description = "API (public), Cognito JWKS, NAT egress"
    from_port   = 0
    to_port     = 0
    protocol    = "-1"
    cidr_blocks = ["0.0.0.0/0"]
  }

  tags = {
    Name = "${local.name_prefix}-web-sg"
  }
}

resource "aws_security_group" "pgbouncer" {
  name        = "${local.name_prefix}-pgbouncer-sg"
  description = "PgBouncer: 6432 from api/worker only, 5432 to RDS"
  vpc_id      = aws_vpc.main.id

  ingress {
    description     = "Pooled Postgres from the api tasks"
    from_port       = local.pgbouncer_port
    to_port         = local.pgbouncer_port
    protocol        = "tcp"
    security_groups = [aws_security_group.api.id]
  }

  ingress {
    description     = "Pooled Postgres from the worker tasks"
    from_port       = local.pgbouncer_port
    to_port         = local.pgbouncer_port
    protocol        = "tcp"
    security_groups = [aws_security_group.worker.id]
  }

  egress {
    description = "PostgreSQL to RDS, plus endpoints/NAT for image pull"
    from_port   = 0
    to_port     = 0
    protocol    = "-1"
    cidr_blocks = ["0.0.0.0/0"]
  }

  tags = {
    Name = "${local.name_prefix}-pgbouncer-sg"
  }
}

resource "aws_security_group" "rds" {
  name        = "${local.name_prefix}-rds-sg"
  description = "PostgreSQL 17: only PgBouncer may connect"
  vpc_id      = aws_vpc.main.id

  ingress {
    description     = "PostgreSQL from PgBouncer"
    from_port       = 5432
    to_port         = 5432
    protocol        = "tcp"
    security_groups = [aws_security_group.pgbouncer.id]
  }

  tags = {
    Name = "${local.name_prefix}-rds-sg"
  }
}

# A SECOND group on the database, for the api tasks.
#
# The api tasks talk to the database DIRECTLY for two things, and both need
# the owner role rather than the tenant role:
#
#   * the owner pool (platform operations: provisioning a tenant, seeding
#     global rule-packs) - it bypasses RLS by design;
#   * the rate-limit buckets (a pre-identity table with no tenant context, so
#     the app role cannot see it).
#
# Without this the deployed API could not open its owner pool at all: the
# database accepted the PgBouncer group and nothing else. The api group
# itself accepts traffic ONLY from the load balancer, so this does not open
# the database to the internet.
#
# WHY A SECOND GROUP AND NOT A RULE ON THE FIRST
#
# A security group's `description` cannot be changed in place - EC2 has no
# API for it - so editing it makes Terraform REPLACE the group, and replacing
# a group that an RDS instance is attached to means detaching the instance's
# network interface, which AWS refuses ("AuthFailure ... DetachNetworkInterface").
# The instance's ENI belongs to RDS.
#
# A second group is added to `vpc_security_group_ids` IN PLACE, and the first
# group keeps its true description: it really does only let PgBouncer in.
resource "aws_security_group" "rds_api" {
  name        = "${local.name_prefix}-rds-api-sg"
  description = "PostgreSQL 17: the api tasks owner pool and rate limits"
  vpc_id      = aws_vpc.main.id

  ingress {
    description     = "PostgreSQL from the api tasks (owner pool and rate limits)"
    from_port       = 5432
    to_port         = 5432
    protocol        = "tcp"
    security_groups = [aws_security_group.api.id]
  }

  tags = {
    Name = "${local.name_prefix}-rds-api-sg"
  }
}

resource "aws_security_group" "vpc_endpoints" {
  name        = "${local.name_prefix}-endpoints-sg"
  description = "Interface endpoints: HTTPS from inside the VPC"
  vpc_id      = aws_vpc.main.id

  ingress {
    description = "HTTPS from the VPC"
    from_port   = 443
    to_port     = 443
    protocol    = "tcp"
    cidr_blocks = [var.vpc_cidr]
  }

  egress {
    description = "Responses back into the VPC"
    from_port   = 0
    to_port     = 0
    protocol    = "-1"
    cidr_blocks = [var.vpc_cidr]
  }

  tags = {
    Name = "${local.name_prefix}-endpoints-sg"
  }
}
