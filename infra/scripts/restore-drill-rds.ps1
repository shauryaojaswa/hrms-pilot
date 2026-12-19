<#
.SYNOPSIS
  Deployed restore drill: snapshot the live RDS instance, restore the snapshot
  to a new instance, prove the restored copy is row-for-row the same AND
  tenant-isolated, then delete the restored instance and the snapshot.

.DESCRIPTION
  This is the deployed counterpart of db/scripts/restore-drill.mjs (which uses
  `docker exec` and is the local drill). It rests on the same facts:

    * a snapshot is restorable only if a NEW instance can be created from it
      (so the drill actually restores one, in the private subnets, with the
      same security group - only PgBouncer/ECS tasks can connect);
    * a restored database is only useful if it holds the same rows: every
      table's count is compared against the live database;
    * the restored copy must still enforce tenant isolation: the full RLS
      proof runs against the restored instance.

  All SQL runs in the one-off db-tools ECS task (run-db-task.ps1) because the
  database has no public endpoint. The master credentials never pass through
  this script: the task reads them from Secrets Manager and builds the URL
  inside the container.

  Cost: the restored db.t4g.micro is billed only for the minutes it exists;
  it is deleted (and its automated backups with it) in a `finally` block.

.EXAMPLE
  .\infra\scripts\restore-drill-rds.ps1
#>
[CmdletBinding()]
param(
  [string]$Region = 'ap-south-1',
  # Keep the restored instance for inspection if a check fails.
  [switch]$KeepOnFailure
)

$ErrorActionPreference = 'Stop'
. "$PSScriptRoot\aws-env.ps1"
$repo = Split-Path (Split-Path $PSScriptRoot -Parent) -Parent

function Get-TfOutputs {
  Push-Location (Join-Path $repo 'infra\terraform')
  try {
    $terraform = (Get-Command terraform -ErrorAction SilentlyContinue).Source
    if (-not $terraform) { $terraform = 'C:\Users\ojaswa\.local\bin\terraform.exe' }
    return ((& $terraform output -json | Out-String) | ConvertFrom-Json)
  }
  finally { Pop-Location }
}

$tf = Get-TfOutputs
$liveId = [string]$tf.rds_instance_identifier.value
$subnetGroup = [string]$tf.db_subnet_group_name.value
$rdsSg = [string]$tf.rds_security_group_id.value
$paramGroup = [string]$tf.db_parameter_group_name.value
if (-not $liveId -or -not $subnetGroup -or -not $rdsSg) {
  throw 'missing RDS outputs - has the full Terraform apply run?'
}

$stamp = (Get-Date).ToUniversalTime().ToString('yyyyMMddHHmmss')
$snapId = "$liveId-drill-$stamp"
$restoredId = "$liveId-drill-$stamp"
$restoredHost = $null
$checksOk = $false
$startedAt = Get-Date

Write-Host "== restore drill: live=$liveId snapshot=$snapId restored=$restoredId =="

try {
  # 1. Snapshot ------------------------------------------------------------
  $t0 = Get-Date
  aws rds create-db-snapshot --region $Region --db-instance-identifier $liveId `
    --db-snapshot-identifier $snapId --query 'DBSnapshot.DBSnapshotIdentifier' --output text | Out-Null
  if ($LASTEXITCODE -ne 0) { throw 'create-db-snapshot failed' }
  aws rds wait db-snapshot-available --region $Region --db-snapshot-identifier $snapId
  if ($LASTEXITCODE -ne 0) { throw 'the snapshot did not become available' }
  Write-Host ("  snapshot available after {0:n0}s" -f ((Get-Date) - $t0).TotalSeconds)

  # 2. Restore to a NEW instance ------------------------------------------
  $t1 = Get-Date
  aws rds restore-db-instance-from-db-snapshot --region $Region `
    --db-instance-identifier $restoredId --db-snapshot-identifier $snapId `
    --db-instance-class db.t4g.micro --db-subnet-group-name $subnetGroup `
    --vpc-security-group-ids $rdsSg --db-parameter-group-name $paramGroup `
    --no-publicly-accessible --no-multi-az --no-deletion-protection `
    --tags Key=managed-by,Value=restore-drill --query 'DBInstance.DBInstanceIdentifier' --output text | Out-Null
  if ($LASTEXITCODE -ne 0) { throw 'restore-db-instance-from-db-snapshot failed' }
  aws rds wait db-instance-available --region $Region --db-instance-identifier $restoredId
  if ($LASTEXITCODE -ne 0) { throw 'the restored instance did not become available' }
  $restoredHost = (aws rds describe-db-instances --region $Region --db-instance-identifier $restoredId `
    --query 'DBInstances[0].Endpoint.Address' --output text).Trim()
  if (-not $restoredHost -or $restoredHost -eq 'None') { throw 'the restored instance has no endpoint' }
  Write-Host ("  restored instance available after {0:n0}s (endpoint hidden)" -f ((Get-Date) - $t1).TotalSeconds)

  # 3. Same rows as live ---------------------------------------------------
  $t2 = Get-Date
  $compare = Join-Path $PSScriptRoot 'run-db-task.ps1'
  # The URL carries `sslmode=verify-full&sslrootcert=...`, not `sslmode=require`.
  # `pg` 8.23 verifies the certificate chain even for `require`, and RDS is
  # signed by Amazon's own root CA which is not in Node's trust store - so the
  # old `sslmode=require` failed with SELF_SIGNED_CERT_IN_CHAIN before a single
  # row was read. The bundle is in the image (see certs/README.md). The `&` is
  # safe here: this string travels as JSON into `sh -c`, where it sits inside
  # double quotes and is not a background operator.
  $tls = 'sslmode=verify-full&sslrootcert=/etc/ssl/certs/rds-ap-south-1-bundle.pem'
  & $compare -Region $Region -EnvironmentOverride @{ DB_HOST = $restoredHost } `
    -Command "export RESTORED_DATABASE_URL=`"postgresql://`${DB_USERNAME}:`${MASTER_PASSWORD}@`${DB_HOST}:`${DB_PORT}/`${DB_NAME}?${tls}`"; node db/scripts/compare-restore.mjs"
  # Name the check that failed, and why it might have failed: a drill that
  # reports "row counts differ" when the connection never succeeded teaches
  # the wrong thing.
  if ($LASTEXITCODE -ne 0) {
    throw 'the row comparison did not pass. If the log above shows SELF_SIGNED_CERT_IN_CHAIN or a connection error, the restored instance was unreachable and the rows were never compared.'
  }
  Write-Host ("  row comparison passed after {0:n0}s" -f ((Get-Date) - $t2).TotalSeconds)

  # 4. Isolation proof against the RESTORED instance -----------------------
  $t3 = Get-Date
  & $compare -Region $Region -EnvironmentOverride @{ DB_HOST = $restoredHost } `
    -Command "export DATABASE_URL=`"postgresql://`${DB_USERNAME}:`${MASTER_PASSWORD}@`${DB_HOST}:`${DB_PORT}/`${DB_NAME}?${tls}`"; export APP_DATABASE_URL=`"postgresql://hrms_app:`${DB_PASSWORD}@`${DB_HOST}:`${DB_PORT}/`${DB_NAME}?${tls}`"; node db/scripts/verify-rls.mjs"
  if ($LASTEXITCODE -ne 0) {
    throw 'the isolation proof did not pass on the restored instance. If the log shows a TLS or connection error, the proof never ran - that is a failed drill, not a failed proof.'
  }
  Write-Host ("  isolation proof passed after {0:n0}s" -f ((Get-Date) - $t3).TotalSeconds)

  $checksOk = $true
  Write-Host ("== restore drill PASSED in {0:n0}s ==" -f ((Get-Date) - $startedAt).TotalSeconds)
}
finally {
  if ($restoredHost -and -not $checksOk -and $KeepOnFailure) {
    Write-Host "  keeping restored instance $restoredId for inspection (-KeepOnFailure)"
  }
  else {
    if ($restoredHost) {
      Write-Host "  deleting restored instance $restoredId"
      aws rds delete-db-instance --region $Region --db-instance-identifier $restoredId `
        --skip-final-snapshot --delete-automated-backups *> $null
      aws rds wait db-instance-deleted --region $Region --db-instance-identifier $restoredId
    }
    Write-Host "  deleting snapshot $snapId"
    aws rds delete-db-snapshot --region $Region --db-snapshot-identifier $snapId *> $null
  }
}
if (-not $checksOk) { exit 1 }
