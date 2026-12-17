<#
.SYNOPSIS
  Run PostgreSQL 17 WITHOUT Docker — for machines where WSL2/Hyper-V is unavailable
  (e.g. Windows Home with virtualization disabled), where Docker Desktop cannot start.

.DESCRIPTION
  Uses the portable EnterpriseDB Windows binaries (no admin rights, no installer):
    https://get.enterprisedb.com/postgresql/postgresql-17.9-1-windows-x64-binaries.zip
  Extract the zip so that <PgHome>\bin\initdb.exe exists, then:

    .\db\scripts\local-pg.ps1 start     # initdb (first run), start, create role + database
    .\db\scripts\local-pg.ps1 status
    .\db\scripts\local-pg.ps1 stop

  The resulting server is identical in behaviour to db/docker-compose.yml: superuser
  `postgres` / `hrms_dev_only`, database `hrms`, runtime role `hrms_app` / `hrms_app_dev_only`,
  listening on 127.0.0.1 only, host auth = scram-sha-256.

  LOCAL DEVELOPMENT ONLY. Production runs on RDS.
#>
[CmdletBinding()]
param(
  # NOTE: the data directory MUST live on NTFS. FAT32/exFAT cannot back a PostgreSQL data
  # directory (and WSL cannot create a VHDX there either). D: on this machine is FAT32,
  # so the default points at E:.
  [string]$PgHome = 'E:\hrms\pg17\pgsql',
  [string]$DataDir = 'E:\hrms\pg17\data',
  [int]$Port = 5432,
  [ValidateSet('start', 'stop', 'status')]
  [string]$Action = 'start'
)

$ErrorActionPreference = 'Stop'

$repoRoot = Split-Path (Split-Path $PSScriptRoot -Parent) -Parent
$initSql = Join-Path $repoRoot 'db\init\00-roles.sql'
$bin = Join-Path $PgHome 'bin'
$initdb = Join-Path $bin 'initdb.exe'
$pgCtl = Join-Path $bin 'pg_ctl.exe'
$psql = Join-Path $bin 'psql.exe'
$logFile = Join-Path (Split-Path $DataDir -Parent) 'postgres.log'
$superPassword = 'hrms_dev_only'

function Invoke-Psql {
  param([string]$Database, [string[]]$Arguments)
  $env:PGPASSWORD = $superPassword
  & $psql -h 127.0.0.1 -p $Port -U postgres -d $Database -v ON_ERROR_STOP=1 @Arguments
  if ($LASTEXITCODE -ne 0) { throw "psql failed (exit $LASTEXITCODE) on database $Database" }
}

switch ($Action) {
  'status' {
    & $pgCtl -D $DataDir status
    break
  }
  'stop' {
    & $pgCtl -D $DataDir -m fast stop
    break
  }
  'start' {
    if (-not (Test-Path $initdb)) {
      throw "PostgreSQL binaries not found at $PgHome. Download and extract the EnterpriseDB zip first."
    }

    $root = Split-Path $DataDir -Parent
    New-Item -ItemType Directory -Force -Path $root | Out-Null
    $volume = (Get-Volume -DriveLetter ([System.IO.Path]::GetPathRoot($DataDir).Substring(0, 1))) 2>$null
    if ($volume -and $volume.FileSystemType -ne 'NTFS') {
      throw "Data directory $DataDir is on $($volume.FileSystemType). PostgreSQL requires NTFS."
    }

    if (-not (Test-Path (Join-Path $DataDir 'PG_VERSION'))) {
      Write-Host 'Initialising cluster ...'
      $pwFile = Join-Path (Split-Path $DataDir -Parent) 'pwfile.txt'
      Set-Content -Path $pwFile -Value $superPassword -NoNewline -Encoding ascii
      try {
        & $initdb -D $DataDir -U postgres -E UTF8 --locale=C --auth-local=trust --auth-host=scram-sha-256 "--pwfile=$pwFile"
        if ($LASTEXITCODE -ne 0) { throw "initdb failed (exit $LASTEXITCODE)" }
      } finally {
        Remove-Item $pwFile -ErrorAction SilentlyContinue
      }
    }

    $status = & $pgCtl -D $DataDir status 2>&1
    if ($LASTEXITCODE -ne 0) {
      & $pgCtl -D $DataDir -l $logFile -o "-p $Port -c listen_addresses=127.0.0.1" -w start
      if ($LASTEXITCODE -ne 0) { throw "pg_ctl start failed (exit $LASTEXITCODE). See $logFile" }
    } else {
      Write-Host "Already running: $status"
    }

    # Role and database, idempotently — mirrors db/init/00-roles.sql + POSTGRES_DB=hrms.
    $roleExists = (Invoke-Psql -Database 'postgres' -Arguments @('-tAc', "SELECT 1 FROM pg_roles WHERE rolname = 'hrms_app'")) -join ''
    if ($roleExists -notmatch '1') {
      Invoke-Psql -Database 'postgres' -Arguments @('-f', $initSql)
      Write-Host 'Created role hrms_app.'
    }
    $dbExists = (Invoke-Psql -Database 'postgres' -Arguments @('-tAc', "SELECT 1 FROM pg_database WHERE datname = 'hrms'")) -join ''
    if ($dbExists -notmatch '1') {
      Invoke-Psql -Database 'postgres' -Arguments @('-c', 'CREATE DATABASE hrms')
      Write-Host 'Created database hrms.'
    }

    Write-Host ''
    Write-Host "READY  owner: postgres://postgres:$superPassword@127.0.0.1:$Port/hrms"
    Write-Host "       app:   postgres://hrms_app:hrms_app_dev_only@127.0.0.1:$Port/hrms"
    Write-Host 'Next:  npm run db:migrate ; npm run db:verify'
    break
  }
}
