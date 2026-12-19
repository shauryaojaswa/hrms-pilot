<#
.SYNOPSIS
  Smoke test one built image, the way it will be deployed.

.DESCRIPTION
  The images are what ship, so they are started the way they will be: with the
  PRODUCTION environment contract - fourteen variables, and a production
  process refuses to start without them - and then checked for the property
  that matters: in jwt mode the development headers are NOT an identity.

  It found a real defect the first time it ran: the bundle left the
  workspace packages external, and their package.json points at TypeScript
  sources, so the image could not start at all (ADR-018).

  Usage:
    .\infra\scripts\smoke-images.ps1 -Role api
    .\infra\scripts\smoke-images.ps1 -Role worker
    .\infra\scripts\smoke-images.ps1 -Role web

  Env: DATABASE_URL (the database the API should reach), SMOKE_API_PORT,
  SMOKE_WEB_PORT (the published ports, so two runs do not fight over one)
#>
[CmdletBinding()]
param(
  [Parameter(Mandatory = $true)]
  [ValidateSet('api', 'worker', 'web')]
  [string]$Role,
  [string]$ApiImage = 'hrms-api:local',
  [string]$WorkerImage = 'hrms-api:local',
  [string]$WebImage = 'hrms-web:local',
  [string]$DatabaseUrl = 'postgres://postgres:hrms_dev_only@host.docker.internal:55432/hrms',
  [int]$ApiPort = 3110,
  [int]$WebPort = 3111
)

$ErrorActionPreference = 'Stop'
$failed = @()

# The identifier-encryption key is generated HERE, not written in the
# repository: a key-shaped literal in the source is exactly what the security
# review greps for, and this one only ever protects a throwaway database.
$bytes = New-Object byte[] 32
$rng = [System.Security.Cryptography.RandomNumberGenerator]::Create()
$rng.GetBytes($bytes)
$rng.Dispose()
$identifierKey = [Convert]::ToBase64String($bytes)

function Check($name, $ok, $detail) {
  if ($ok) {
    Write-Host "  ok   $name"
  } else {
    Write-Host "  FAIL $name - $detail"
    $script:failed += $name
  }
}

if ($Role -eq 'api') {
  Write-Host 'the API image, with the production environment contract'
  $apiName = "smoke-api-$PID"
  docker rm -f $apiName *> $null
  docker run -d --name $apiName -p "${ApiPort}:3000" `
    -e NODE_ENV=production `
    -e PORT=3000 `
    -e PG_POOL_MAX=10 `
    -e AUTH_MODE=jwt `
    -e DATABASE_URL=$DatabaseUrl `
    -e APP_DATABASE_URL=$DatabaseUrl `
    -e COGNITO_USER_POOL_ID=ci_local `
    -e COGNITO_CLIENT_ID=ci-client `
    -e COGNITO_DOMAIN=http://localhost:8443 `
    -e COGNITO_ISSUER=http://localhost:8443 `
    -e API_PUBLIC_URL=http://localhost:$ApiPort `
    -e WEB_APP_URL=http://localhost:$WebPort `
    -e SESSION_SECRET=ci-session-secret-value-not-used `
    -e HRMS_IDENTIFIER_ENCRYPTION_KEY=$identifierKey `
    -e COOKIE_DOMAIN=localhost `
    -e S3_BUCKET=ci-bucket `
    -e AWS_REGION=ap-south-1 `
    -e CORS_ORIGINS=http://localhost:$WebPort `
    $ApiImage *> $null

  $healthy = $false
  for ($i = 0; $i -lt 40; $i++) {
    Start-Sleep -Seconds 1
    try {
      $r = Invoke-WebRequest -Uri "http://localhost:$ApiPort/health" -UseBasicParsing -TimeoutSec 4
      if ($r.StatusCode -eq 200) { $healthy = $true; break }
    } catch { }
  }
  if ($healthy) {
    Check 'the API image starts with the production contract and answers /health' $true ''
  } else {
    $logs = (docker logs $apiName 2>&1 | Out-String) -split "`n" | Select-Object -Last 6
    Check 'the API image starts with the production contract and answers /health' $false ($logs -join ' | ')
  }

  if ($healthy) {
    # And the dev headers must NOT be an identity in jwt mode.
    $code = 0
    try {
      Invoke-WebRequest -Uri "http://localhost:$ApiPort/v1/employees" -UseBasicParsing -TimeoutSec 10 `
        -Headers @{ 'x-tenant-id' = '222baa86-61b7-48ad-8c85-64c4a8d9c904'; 'x-user-id' = '11111111-1111-4111-8111-111111111111'; 'x-roles' = 'hr.view' } *> $null
      $code = 200
    } catch {
      try { $code = $_.Exception.Response.StatusCode.value__ } catch { $code = 0 }
    }
    Check 'a request carrying the dev headers is refused' ($code -eq 401 -or $code -eq 403) "status $code"
  }
  docker rm -f $apiName *> $null
}

if ($Role -eq 'worker') {
  Write-Host 'the worker image'
  $workerName = "smoke-worker-$PID"
  docker rm -f $workerName *> $null
  docker run -d --name $workerName `
    -e NODE_ENV=production `
    -e DATABASE_URL=$DatabaseUrl `
    -e APP_DATABASE_URL=$DatabaseUrl `
    -e PG_POOL_MAX=5 `
    -e PAYROLL_QUEUE=payroll_jobs `
    -e SESSION_SECRET=ci-session-secret-value-not-used `
    -e HRMS_IDENTIFIER_ENCRYPTION_KEY=$identifierKey `
    -e S3_BUCKET=ci-bucket `
    -e AWS_REGION=ap-south-1 `
    $WorkerImage node dist/worker.js *> $null
  # The worker says it is alive every fifteen seconds, so the wait has to be
  # longer than that - a worker that has started but not yet reported is
  # still a worker that has not proved anything.
  $alive = $false
  for ($i = 0; $i -lt 45; $i++) {
    Start-Sleep -Seconds 1
    $workerLogs = (docker logs $workerName 2>&1 | Out-String)
    if ($workerLogs -match 'worker alive') { $alive = $true; break }
  }
  Check 'the worker image starts and says it is alive' $alive (($workerLogs -split "`n" | Select-Object -Last 3) -join ' | ')
  docker rm -f $workerName *> $null
}

if ($Role -eq 'web') {
  Write-Host 'the web image'
  $webName = "smoke-web-$PID"
  docker rm -f $webName *> $null
  docker run -d --name $webName -p "${WebPort}:3001" `
    -e NODE_ENV=production `
    -e PORT=3001 `
    -e NEXT_PUBLIC_API_BASE_URL=http://localhost:$ApiPort `
    $WebImage *> $null
  $webOk = $false
  for ($i = 0; $i -lt 45; $i++) {
    Start-Sleep -Seconds 1
    try {
      $r = Invoke-WebRequest -Uri "http://localhost:$WebPort/login" -UseBasicParsing -TimeoutSec 4
      if ($r.StatusCode -eq 200) { $webOk = $true; break }
    } catch { }
  }
  Check 'the web image serves the login page' $webOk ''
  docker rm -f $webName *> $null
}

Write-Host ''
if ($failed.Count -gt 0) {
  Write-Host "$($failed.Count) smoke check(s) failed: $($failed -join ', ')"
  exit 1
}
Write-Host "the $Role image starts and answers"
