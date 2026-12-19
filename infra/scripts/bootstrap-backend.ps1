<#
.SYNOPSIS
  One-time bootstrap of the Terraform remote state (Windows).

.DESCRIPTION
  The same procedure as infra/scripts/bootstrap-backend.sh, for a Windows host.
  The state of this stack is the record of what exists: the RDS instance, the
  KMS keys, the Secrets Manager secrets, the Cognito pool. A local
  terraform.tfstate on one laptop is a single lost disk away from losing that
  record, and it cannot be locked, so two applies can corrupt it.

  The backend cannot be created by Terraform - it is where Terraform keeps its
  own state - so it is created once, out of band, by this script.

  It is idempotent: running it twice changes nothing.

.EXAMPLE
  .\infra\scripts\bootstrap-backend.ps1 -Environment prod
#>
[CmdletBinding()]
param(
  [string]$Region = 'ap-south-1',
  [string]$Project = 'hrms',
  [string]$Environment = 'prod',
  [string]$StateBucket = '',
  [string]$LockTable = '',
  [string]$StateKey = ''
)

$ErrorActionPreference = 'Stop'

if (-not $StateBucket) { $StateBucket = "$Project-$Environment-tfstate" }
if (-not $LockTable) { $LockTable = "$Project-$Environment-tfstate-locks" }
if (-not $StateKey) { $StateKey = "$Project/$Environment/terraform.tfstate" }

$outDir = Join-Path (Split-Path $PSScriptRoot -Parent) 'terraform'

Write-Host "region      : $Region"
Write-Host "state bucket: $StateBucket"
Write-Host "lock table  : $LockTable"
Write-Host "state key   : $StateKey"

# --- the bucket: versioned, encrypted, closed to the public -----------------
$eap = $ErrorActionPreference; $ErrorActionPreference = 'Continue'
aws s3api head-bucket --bucket $StateBucket --region $Region *> $null
$stateBucketExists = ($LASTEXITCODE -eq 0)
$ErrorActionPreference = $eap
if ($stateBucketExists) {
  Write-Host 'the state bucket already exists'
}
else {
  Write-Host 'creating the state bucket'
  if ($Region -eq 'us-east-1') {
    aws s3api create-bucket --bucket $StateBucket --region $Region
  }
  else {
    aws s3api create-bucket --bucket $StateBucket --region $Region `
      --create-bucket-configuration "LocationConstraint=$Region"
  }
}

aws s3api put-bucket-versioning --bucket $StateBucket --region $Region `
  --versioning-configuration Status=Enabled

aws s3api put-bucket-encryption --bucket $StateBucket --region $Region `
  --server-side-encryption-configuration `
  '{"Rules":[{"ApplyServerSideEncryptionByDefault":{"SSEAlgorithm":"AES256"},"BucketKeyEnabled":true}]}'

aws s3api put-public-access-block --bucket $StateBucket --region $Region `
  --public-access-block-configuration `
  'BlockPublicAcls=true,IgnorePublicAcls=true,BlockPublicPolicy=true,RestrictPublicBuckets=true'

aws s3api put-ownership-controls --bucket $StateBucket --region $Region `
  --ownership-controls '{"Rules":[{"ObjectOwnership":"BucketOwnerEnforced"}]}'

# --- the lock table: without it two applies can lose one of the two ---------
$eap = $ErrorActionPreference; $ErrorActionPreference = 'Continue'
aws dynamodb describe-table --table-name $LockTable --region $Region *> $null
$lockTableExists = ($LASTEXITCODE -eq 0)
$ErrorActionPreference = $eap
if ($lockTableExists) {
  Write-Host 'the lock table already exists'
}
else {
  Write-Host 'creating the lock table'
  aws dynamodb create-table --table-name $LockTable --region $Region `
    --attribute-definitions AttributeName=LockID,AttributeType=S `
    --key-schema AttributeName=LockID,KeyType=HASH `
    --billing-mode PAY_PER_REQUEST `
    --tags 'Key=managed-by,Value=bootstrap-backend'
  # PITR is not a create-table option; it is turned on afterwards. A brand-new
  # table answers ContinuousBackupsUnavailableException for a few seconds while
  # AWS switches backups on, so retry briefly.
  for ($attempt = 1; $attempt -le 8; $attempt++) {
    $eap = $ErrorActionPreference; $ErrorActionPreference = 'Continue'
    aws dynamodb update-continuous-backups --table-name $LockTable --region $Region `
      --point-in-time-recovery-specification PointInTimeRecoveryEnabled=true *> $null
    $pitr = ($LASTEXITCODE -eq 0)
    $ErrorActionPreference = $eap
    if ($pitr) { break }
    Start-Sleep -Seconds 5
  }
  if (-not $pitr) { Write-Host 'warning: could not enable point-in-time recovery on the lock table yet; re-run this script to finish it' }
}

# --- the backend file: written, never committed -----------------------------
$backend = @"
# Written by infra/scripts/bootstrap-backend.ps1 on $(Get-Date -Format 'yyyy-MM-ddTHH:mm:ssZ').
# This file names a bucket that exists only in this AWS account: do not commit it.
bucket         = "$StateBucket"
key            = "$StateKey"
region         = "$Region"
dynamodb_table = "$LockTable"
encrypt        = true
"@
$backendPath = Join-Path $outDir 'backend.hcl'
Set-Content -Path $backendPath -Value $backend -Encoding utf8

Write-Host ''
Write-Host "wrote $backendPath"
Write-Host ''
Write-Host 'next:'
Write-Host '  cd infra/terraform'
Write-Host '  terraform init -backend-config=backend.hcl'
Write-Host "  terraform plan -var-file=envs/$Environment.tfvars"
