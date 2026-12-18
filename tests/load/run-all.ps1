# Runs every drill in sequence. Drills are NOT run in parallel (they invalidate
# each other). Stops on the first failure.
#
#   .\tests\load\run-all.ps1
#
# This is the product's end-to-end test: the vertical slice (200 employees,
# imported, run, approved, locked, bank file), the chaos cases, the fairness
# cases, the parallel-run rehearsal, and the two measurement drills.
param(
  [string]$ApiBase = 'http://localhost:3000',
  [int]$Employees = 200
)
$ErrorActionPreference = 'Stop'
$repo = Split-Path (Split-Path $PSScriptRoot -Parent) -Parent
Push-Location $repo
$env:E2E_API_BASE = $ApiBase

# Each entry: the script, then its arguments.
$drills = @(
  @{ script = 'tests/load/pilot-run.mjs'; args = @('--employees', "$Employees") },
  @{ script = 'tests/load/duplicate-device-push.mjs'; args = @() },
  @{ script = 'tests/load/db-timeout.mjs'; args = @() },
  @{ script = 'tests/load/deploy-during-payroll.mjs'; args = @() },
  @{ script = 'tests/load/noisy-neighbour.mjs'; args = @() },
  @{ script = 'tests/load/worker-drill.mjs'; args = @() },
  @{ script = 'tests/load/worker-fairness.mjs'; args = @() },
  @{ script = 'tests/load/reconciliation-rehearsal.mjs'; args = @() },
  # The two measurement drills: they need no API, only the database.
  @{ script = 'tests/load/query-plans.mjs'; args = @() },
  @{ script = 'tests/load/growth-projection.mjs'; args = @() }
)

foreach ($d in $drills) {
  Write-Host "`n===== $($d.script) ====="
  node $d.script @($d.args)
  if ($LASTEXITCODE -ne 0) { Write-Host "FAILED: $($d.script)"; Pop-Location; exit $LASTEXITCODE }
}
Pop-Location
Write-Host "`nall drills passed"
