# Single-region provider: every resource (including S3 buckets and RDS) is
# created in ap-south-1 so no payroll data, document or backup leaves India.
provider "aws" {
  region = var.aws_region

  default_tags {
    tags = local.tags
  }
}

provider "random" {}
