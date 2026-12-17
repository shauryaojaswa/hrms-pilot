<#
.SYNOPSIS
  Bring up the local Postgres container and wait until the Docker engine is actually usable.

.DESCRIPTION
  Docker Desktop on a fresh machine needs a moment to create its WSL distro; this script waits
  for the engine, then starts the stack defined in db/docker-compose.yml.

    .\db\scripts\docker-up.ps1            # wait for engine + compose up
    .\db\scripts\docker-up.ps1 -Timeout 300
#>
[CmdletBinding()]
param(
  [int]$Timeout = 240,
  [switch]$SkipStart
)

$ErrorActionPreference = 'Stop'
$compose = Join-Path (Split-Path (Split-Path $PSScriptRoot -Parent) -Parent) 'db\docker-compose.yml'

function Engine-Ready {
  try { docker info --format '{{.ServerVersion}}' 2>$null | Out-Null; return $LASTEXITCODE -eq 0 }
  catch { return $false }
}

if (-not (Engine-Ready)) {
  if (-not $SkipStart) {
    $desktop = 'C:\Program Files\Docker\Docker\Docker Desktop.exe'
    if (Test-Path $desktop) {
      Write-Host 'Starting Docker Desktop ...'
      Start-Process $desktop
    }
  }
  Write-Host "Waiting for the Docker engine (timeout ${Timeout}s) ..."
  $deadline = (Get-Date).AddSeconds($Timeout)
  while (-not (Engine-Ready) -and (Get-Date) -lt $deadline) { Start-Sleep -Seconds 5 }
  if (-not (Engine-Ready)) {
    throw "Docker engine did not become ready within ${Timeout}s. Check: docker info, and the Docker Desktop log at $env:LOCALAPPDATA\Docker\log\host\com.docker.backend.exe.log"
  }
}

$version = docker info --format '{{.ServerVersion}}'
Write-Host "Docker engine $version is up."

docker compose -f $compose up -d
if ($LASTEXITCODE -ne 0) { throw 'docker compose up failed' }

# Wait for Postgres to accept connections.
$deadline = (Get-Date).AddSeconds(90)
while ((Get-Date) -lt $deadline) {
  docker exec hrms-db pg_isready -U postgres -d hrms *> $null
  if ($LASTEXITCODE -eq 0) { break }
  Start-Sleep -Seconds 3
}
docker exec hrms-db pg_isready -U postgres -d hrms *> $null
if ($LASTEXITCODE -ne 0) { throw 'Postgres container did not become ready' }

Write-Host 'Postgres is ready on localhost:5432. Next: npm run db:migrate ; npm run db:verify'
