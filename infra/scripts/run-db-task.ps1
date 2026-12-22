<#
.SYNOPSIS
  Run a command in the one-off db-tools task inside the private VPC and print
  its log output and exit code (Windows).

.DESCRIPTION
  RDS has no public endpoint, so migrations, the app-role bootstrap, the RLS
  proof and the demo seed run as a one-off ECS task using the
  hrms-<env>-db-tools task definition, the private subnets and the PgBouncer
  security group (the only security group the database accepts).

  The task definition already carries every connection string the scripts
  need:

    DATABASE_URL     the owner (master) role, straight to RDS
    APP_DATABASE_URL the app role, straight to RDS, with the RDS root CA
                     named so the certificate is VERIFIED, not merely encrypted

  So a command is just the command: no URL is built in a shell, and no
  password travels through a command line.

.EXAMPLE
  .\infra\scripts\run-db-task.ps1 -Command 'node db/scripts/migrate.mjs'

.EXAMPLE
  # The app role's bootstrap, then the isolation proof.
  .\infra\scripts\run-db-task.ps1 -Command 'node db/scripts/ensure-app-role.mjs'
  .\infra\scripts\run-db-task.ps1 -Command 'node db/scripts/verify-rls.mjs'
#>
[CmdletBinding()]
param(
  [Parameter(Mandatory = $true)]
  [string]$Command,
  [string]$Region = 'ap-south-1',
  [int]$TimeoutSeconds = 900,
  # Variables the container sees as if they were set in the task definition
  # (run-task environment override). Used by the restore drill to point DB_HOST
  # at the restored instance.
  [hashtable]$EnvironmentOverride = @{},
  # Extra security groups for the task, so a one-off task can reach the same
  # hosts the application reaches (the api group, which the pooler accepts).
  [string[]]$AdditionalSecurityGroupId = @()
)

$ErrorActionPreference = 'Stop'
$repo = Split-Path (Split-Path $PSScriptRoot -Parent) -Parent
$tmp = Join-Path ([System.IO.Path]::GetTempPath()) ("hrms-run-task-{0}.json" -f ([guid]::NewGuid().ToString('N')))

Push-Location (Join-Path $repo 'infra\terraform')
try {
  $terraform = (Get-Command terraform -ErrorAction SilentlyContinue).Source
  if (-not $terraform) { $terraform = 'C:\Users\ojaswa\.local\bin\terraform.exe' }
  # Terraform writes its warnings and progress to STDERR, and Windows
  # PowerShell 5.1 turns stderr from a native command into an ErrorRecord -
  # with 'Stop' the first such line aborts the script mid-flight (it did:
  # this script died on a terraform notice while the database waited). The
  # guard covers this one call; every other failure in this script stays
  # loud, because this script talks to the production database.
  $prev = $ErrorActionPreference
  $ErrorActionPreference = 'Continue'
  try {
    $out = (& $terraform output -json | Out-String) | ConvertFrom-Json
  } finally {
    $ErrorActionPreference = $prev
  }
} finally {
  Pop-Location
}

$taskDefArn = $out.db_tools_task_definition_arn.value
if (-not $taskDefArn) { throw 'db_tools_task_definition_arn is empty - has the full apply run?' }
$cluster = $out.ecs_cluster_name.value
$subnets = @($out.private_subnet_ids.value)
$sg = $out.pgbouncer_security_group_id.value
$logGroup = $out.api_log_group_name.value

$containerOverride = @{
  name    = 'db-tools'
  command = @('sh', '-c', $Command)
}
if ($EnvironmentOverride -and $EnvironmentOverride.Count -gt 0) {
  $containerOverride.environment = @(
    foreach ($k in $EnvironmentOverride.Keys) {
      @{ name = $k; value = [string]$EnvironmentOverride[$k] }
    }
  )
}

$input_ = @{
  cluster        = $cluster
  launchType     = 'FARGATE'
  taskDefinition = $taskDefArn
  startedBy      = 'db-tools'
  count          = 1
  networkConfiguration = @{
    awsvpcConfiguration = @{
      subnets        = $subnets
      securityGroups = @($sg) + @($AdditionalSecurityGroupId | Where-Object { $_ })
      assignPublicIp = 'DISABLED'
    }
  }
  overrides = @{
    containerOverrides = @(
      $containerOverride
    )
  }
}
# Written WITHOUT a byte-order mark: Windows PowerShell 5.1's `Set-Content
# -Encoding utf8` writes a BOM, and the AWS CLI refuses a JSON file that starts
# with one ("Invalid JSON received").
$json = $input_ | ConvertTo-Json -Depth 8
[System.IO.File]::WriteAllText($tmp, $json, (New-Object System.Text.UTF8Encoding($false)))

try {
  $taskArn = (aws ecs run-task --region $Region --cli-input-json "file://$($tmp -replace '\\','/')" --query 'tasks[0].taskArn' --output text).Trim()
  if ($LASTEXITCODE -ne 0 -or -not $taskArn -or $taskArn -eq 'None') { throw 'aws ecs run-task failed' }
  Write-Host "task started: $taskArn"

  # Wait for the task to stop (bounded by TimeoutSeconds).
  $deadline = (Get-Date).AddSeconds($TimeoutSeconds)
  do {
    Start-Sleep -Seconds 5
    $status = (aws ecs describe-tasks --region $Region --cluster $cluster --tasks $taskArn --query 'tasks[0].lastStatus' --output text).Trim()
  } while ($status -notin @('STOPPED', 'None') -and (Get-Date) -lt $deadline)

  $desc = (aws ecs describe-tasks --region $Region --cluster $cluster --tasks $taskArn --output json | Out-String) | ConvertFrom-Json
  $task = $desc.tasks[0]
  $container = $task.containers | Where-Object { $_.name -eq 'db-tools' } | Select-Object -First 1
  $exitCode = $null
  if ($container -and $container.PSObject.Properties.Name -contains 'exitCode') { $exitCode = $container.exitCode }

  $taskId = ($taskArn -split '/')[-1]
  $stream = "db-tools/db-tools/$taskId"
  Write-Host "--- log ($logGroup / $stream) ---"
  try {
    $events = (aws logs get-log-events --region $Region --log-group-name $logGroup --log-stream-name $stream --start-from-head --query 'events[].message' --output text 2>$null | Out-String)
    if ($events.Trim()) { Write-Host $events.TrimEnd() }
  } catch {
    Write-Host '(no log output yet - the task may still be starting; check the log group)'
  }
  Write-Host '--- end log ---'
  if ($task.stoppedReason) { Write-Host "stopped: $($task.stoppedReason)" }
  if ($null -eq $exitCode) { Write-Host 'exit code: unknown'; exit 1 }
  Write-Host "exit code: $exitCode"
  exit $exitCode
}
finally {
  Remove-Item -Path $tmp -Force -ErrorAction SilentlyContinue
}
