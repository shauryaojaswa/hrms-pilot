# Starts one API instance, runs one load scenario against it, stops the API.
#
# This keeps every measurement self-contained: a crash or a restart of the
# surrounding environment cannot leave a stale API behind, and the load run's
# note records the exact pool size it measured.
#
#   .\tests\load\run.ps1 -Scenario read    -Vus 300 -Duration 180 -Pool 10
#   .\tests\load\run.ps1 -Scenario payroll -Vus 300 -Duration 180 -Pool 50
#
param(
  [ValidateSet('read', 'payroll', 'mixed')] [string]$Scenario = 'read',
  [int]$Vus = 300,
  [int]$Duration = 180,
  [int]$Ramp = 30,
  [int]$Pool = 10,
  [int]$Port = 3100,
  [int]$Warmup = 10,
  [string]$Note = ''
)

$ErrorActionPreference = 'Stop'
$repo = Split-Path (Split-Path $PSScriptRoot -Parent) -Parent
Push-Location $repo
$api = $null
try {
  $env:PORT = "$Port"
  $env:PG_POOL_MAX = "$Pool"
  $logDir = Join-Path $PSScriptRoot 'artifacts'
  New-Item -ItemType Directory -Force -Path $logDir | Out-Null
  $stamp = Get-Date -Format 'yyyyMMdd-HHmmss'
  $apiOut = Join-Path $logDir "api-$Port-pool$Pool-$stamp.log"
  $apiErr = Join-Path $logDir "api-$Port-pool$Pool-$stamp.err.log"

  Write-Host "starting API on :$Port with PG_POOL_MAX=$Pool ..."
  $api = Start-Process -FilePath 'npx.cmd' -ArgumentList 'tsx', 'apps/api/src/main.ts' `
    -PassThru -NoNewWindow -RedirectStandardOutput $apiOut -RedirectStandardError $apiErr

  $ready = $false
  for ($i = 0; $i -lt 120; $i++) {
    try {
      Invoke-WebRequest "http://127.0.0.1:$Port/health" -UseBasicParsing -TimeoutSec 2 | Out-Null
      $ready = $true; break
    } catch { Start-Sleep -Milliseconds 500 }
  }
  if (-not $ready) { throw "API did not become ready on :$Port (see $apiErr)" }

  $note = if ($Note) { $Note } else { "PG_POOL_MAX=$Pool" }
  $json = Join-Path $logDir "$Scenario-$Vus-pool$Pool-$stamp.json"
  node tests/load/load.mjs --scenario $Scenario --vus $Vus --duration $Duration --ramp $Ramp `
    --warmup $Warmup --base-url "http://127.0.0.1:$Port" --note $note --json $json

  if ($api.HasExited) { Write-Warning "the API process exited during the run (exit code $($api.ExitCode))" }
}
finally {
  if ($api -and -not $api.HasExited) { taskkill /PID $api.Id /T /F 2>&1 | Out-Null }
  # npx.cmd can exit before its node child: make sure nothing is left listening.
  $leftover = Get-NetTCPConnection -LocalPort $Port -State Listen -ErrorAction SilentlyContinue |
    Select-Object -ExpandProperty OwningProcess -Unique
  foreach ($procId in $leftover) { taskkill /PID $procId /T /F 2>&1 | Out-Null }
  Pop-Location
}
