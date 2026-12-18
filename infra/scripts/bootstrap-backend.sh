#!/usr/bin/env bash
# ---------------------------------------------------------------------------
# One-time bootstrap of the Terraform remote state.
#
# The state of this stack is the record of what exists: the RDS instance, the
# KMS keys, the Secrets Manager secrets, the Cognito pool. A local
# `terraform.tfstate` on one laptop is a single lost disk away from losing
# that record, and it cannot be locked, so two applies can corrupt it.
#
# The backend cannot be created by Terraform - it is where Terraform keeps
# its own state - so it is created once, out of band, by this script. After
# this has run, every apply uses:
#
#   terraform init -backend-config=backend.hcl
#
# Usage:
#   AWS_REGION=ap-south-1 PROJECT=hrms ENVIRONMENT=prod ./bootstrap-backend.sh
#
# It is idempotent: running it twice changes nothing.
# ---------------------------------------------------------------------------
set -euo pipefail

REGION="${AWS_REGION:-ap-south-1}"
PROJECT="${PROJECT:-hrms}"
ENVIRONMENT="${ENVIRONMENT:-prod}"
STATE_BUCKET="${STATE_BUCKET:-${PROJECT}-${ENVIRONMENT}-tfstate}"
LOCK_TABLE="${LOCK_TABLE:-${PROJECT}-${ENVIRONMENT}-tfstate-locks}"
STATE_KEY="${STATE_KEY:-${PROJECT}/${ENVIRONMENT}/terraform.tfstate}"
HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
OUT_DIR="${HERE}/../terraform"

echo "region      : ${REGION}"
echo "state bucket: ${STATE_BUCKET}"
echo "lock table  : ${LOCK_TABLE}"
echo "state key   : ${STATE_KEY}"

# ── the bucket ───────────────────────────────────────────────────────────────
# Versioned, encrypted, and closed to the public. The state contains
# connection strings and key material in plain JSON attributes, so it must
# never be readable by anyone but the account.
if aws s3api head-bucket --bucket "${STATE_BUCKET}" --region "${REGION}" >/dev/null 2>&1; then
  echo "the state bucket already exists"
else
  echo "creating the state bucket"
  # us-east-1 rejects a location constraint; everywhere else needs one.
  if [ "${REGION}" = "us-east-1" ]; then
    aws s3api create-bucket --bucket "${STATE_BUCKET}" --region "${REGION}"
  else
    aws s3api create-bucket \
      --bucket "${STATE_BUCKET}" --region "${REGION}" \
      --create-bucket-configuration "LocationConstraint=${REGION}"
  fi
fi

aws s3api put-bucket-versioning \
  --bucket "${STATE_BUCKET}" --region "${REGION}" \
  --versioning-configuration Status=Enabled

aws s3api put-bucket-encryption \
  --bucket "${STATE_BUCKET}" --region "${REGION}" \
  --server-side-encryption-configuration \
  '{"Rules":[{"ApplyServerSideEncryptionByDefault":{"SSEAlgorithm":"AES256"},"BucketKeyEnabled":true}]}'

aws s3api put-public-access-block \
  --bucket "${STATE_BUCKET}" --region "${REGION}" \
  --public-access-block-configuration \
  "BlockPublicAcls=true,IgnorePublicAcls=true,BlockPublicPolicy=true,RestrictPublicBuckets=true"

aws s3api put-ownership-controls \
  --bucket "${STATE_BUCKET}" --region "${REGION}" \
  --ownership-controls '{"Rules":[{"ObjectOwnership":"BucketOwnerEnforced"}]}'

# ── the lock table ───────────────────────────────────────────────────────────
# Without it, two applies can write the state at the same time and lose one
# of the two. Terraform >= 1.10 also supports S3-native locking, but the table
# is the portable answer and costs nothing at this scale.
if aws dynamodb describe-table --table-name "${LOCK_TABLE}" --region "${REGION}" >/dev/null 2>&1; then
  echo "the lock table already exists"
else
  echo "creating the lock table"
  aws dynamodb create-table \
    --table-name "${LOCK_TABLE}" --region "${REGION}" \
    --attribute-definitions AttributeName=LockID,AttributeType=S \
    --key-schema AttributeName=LockID,KeyType=HASH \
    --billing-mode PAY_PER_REQUEST \
    --point-in-time-recovery-specification '{"PointInTimeRecoveryEnabled":true}' \
    --tags "Key=managed-by,Value=bootstrap-backend"
fi

# ── the backend file ─────────────────────────────────────────────────────────
# It is written, never committed: it names a bucket that exists only in this
# account. `backend.hcl` is in .gitignore.
cat > "${OUT_DIR}/backend.hcl" <<EOF
# Written by infra/scripts/bootstrap-backend.sh on $(date -u +%Y-%m-%dT%H:%M:%SZ).
# This file names a bucket that exists only in this AWS account: do not commit it.
bucket         = "${STATE_BUCKET}"
key            = "${STATE_KEY}"
region         = "${REGION}"
dynamodb_table = "${LOCK_TABLE}"
encrypt        = true
EOF

echo
echo "wrote ${OUT_DIR}/backend.hcl"
echo
echo "next:"
echo "  cd infra/terraform"
echo "  terraform init -backend-config=backend.hcl"
echo "  terraform plan -var-file=envs/${ENVIRONMENT}.tfvars"
