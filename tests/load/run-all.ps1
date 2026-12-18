# Runs every drill in sequence. Drills are NOT run in parallel (they invalidate
# each other). Stops on the first failure.
#
#   .\tests\load\run-all.ps1
param(
  [string]$ApiBase = 'http://localhost:3000'
)
$ErrorActionPreference = 'Stop'
$repo = Split-Path (Split-Path $PSScriptRoot -Parent) -Parent
Push-Location $repo
$env:E2E_API_BASE = $ApiBase
$drills = @(
  'tests/load/duplicate-device-push.mjs',
  'tests/load/db-timeout.mjs',
  'tests/load/deploy-during-payroll.mjs',
  'tests/load/noisy-neighbour.mjs'
)
foreach ($d in $drills) {
  Write-Host "`n===== $d ====="
  node $d
  if ($LASTEXITCODE -ne 0) { Write-Host "FAILED: $d"; Pop-Location; exit $LASTEXITCODE }
}
Pop-Location
Write-Host "`nall drills passed"