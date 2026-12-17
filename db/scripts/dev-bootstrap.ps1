<#
.SYNOPSIS
  One-shot dev bootstrap: start Docker Desktop, wait for the engine, bring up Postgres,
  apply migrations, then verify RLS. Run this after a reboot (or any time the stack is down).

.EXAMPLE
  .\db\scripts\dev-bootstrap.ps1
#>
[CmdletBinding()]
param(
  [int]$EngineTimeout = 420,
  [switch]$SkipEngineStart
)

# Native commands (docker, node) write to stderr when they fail; under 'Stop' that becomes a
# terminating error, which killed the first run of this script. We check exit codes explicitly.
$ErrorActionPreference = 'Continue'
$repo = Split-Path (Split-Path $PSScriptRoot -Parent) -Parent
$compose = Join-Path $repo 'db\docker-compose.yml'
$log = Join-Path $repo 'db\bootstrap.log'

function Say($m) {
  $line = "[{0}] {1}" -f (Get-Date -Format 'HH:mm:ss'), $m
  Write-Host $line
  Add-Content -Path $log -Value $line
}

if (Test-Path $log) { Remove-Item $log -Force }

function Engine-Ready {
  cmd.exe /c "docker info --format {{.ServerVersion}} 2>nul" | Out-Null
  return $LASTEXITCODE -eq 0
}

Say 'Bootstrap starting.'

if (-not (Engine-Ready)) {
  if (-not $SkipEngineStart) {
    $desktop = 'C:\Program Files\Docker\Docker\Docker Desktop.exe'
    if (Test-Path $desktop) {
      Say 'Launching Docker Desktop ...'
      Start-Process $desktop
    }
  }
  Say "Waiting for the Docker engine (up to ${EngineTimeout}s) ..."
  $deadline = (Get-Date).AddSeconds($EngineTimeout)
  while (-not (Engine-Ready) -and (Get-Date) -lt $deadline) { Start-Sleep -Seconds 5 }
  if (-not (Engine-Ready)) {
    Say 'FAILED: Docker engine did not become ready.'
    Say 'Check: docker info  /  %LOCALAPPDATA%\Docker\log\host\com.docker.backend.exe.log'
    exit 1
  }
}
Say ("Docker engine {0} is up." -f (docker info --format '{{.ServerVersion}}'))

Say 'docker compose up -d ...'
docker compose -f $compose up -d
if ($LASTEXITCODE -ne 0) { Say 'FAILED: docker compose up'; exit 1 }

Say 'Waiting for Postgres ...'
$deadline = (Get-Date).AddSeconds(120)
while ((Get-Date) -lt $deadline) {
  docker exec hrms-db pg_isready -U postgres -d hrms *> $null
  if ($LASTEXITCODE -eq 0) { break }
  Start-Sleep -Seconds 3
}
docker exec hrms-db pg_isready -U postgres -d hrms *> $null
if ($LASTEXITCODE -ne 0) { Say 'FAILED: Postgres not ready'; exit 1 }
Say 'Postgres is ready.'

Push-Location $repo
try {
  Say 'Applying migrations ...'
  node db/scripts/migrate.mjs
  if ($LASTEXITCODE -ne 0) { Say 'FAILED: migrations'; exit 1 }

  Say 'Verifying RLS ...'
  node db/scripts/verify-rls.mjs
  if ($LASTEXITCODE -ne 0) { Say 'FAILED: RLS verification'; exit 1 }
  Say 'All good.'
}
finally {
  Pop-Location
}

# One-shot: remove the logon task that launched this script.
Unregister-ScheduledTask -TaskName 'HRMS-Dev-Bootstrap' -Confirm:$false -ErrorAction SilentlyContinue
Say 'Logon task removed; bootstrap is complete.'

