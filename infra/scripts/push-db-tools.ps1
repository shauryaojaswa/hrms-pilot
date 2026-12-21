<#
.SYNOPSIS
  Build the database-tooling image and push it to the API repository under a
  db-tools-* tag (Windows).

.DESCRIPTION
  The database has no public endpoint, so migrations, the app-role bootstrap
  and the RLS proof run as a one-off ECS task inside the private VPC. This
  image carries db/scripts + pg for that task.

  It is pushed to the API ECR repository (already created by Terraform, the
  execution role can pull it) under a DIFFERENT tag; the repositories are
  IMMUTABLE, so the tag must be new every time.

.EXAMPLE
  .\infra\scripts\push-db-tools.ps1
  .\infra\scripts\push-db-tools.ps1 -Tag db-tools-20261219-abc1234
#>
[CmdletBinding()]
param(
  [string]$Region = 'ap-south-1',
  [string]$Registry = '',
  [string]$Prefix = '',
  [string]$Tag = ''
)

# 'Continue', not 'Stop': Windows PowerShell 5.1 turns native stderr into an
# ErrorRecord and 'Stop' makes the first one fatal - Docker writes its build
# progress there, so 'Stop' aborted a healthy build at its first progress
# line. Native failures are caught explicitly below via $LASTEXITCODE.
$ErrorActionPreference = 'Continue'
$repo = Split-Path (Split-Path $PSScriptRoot -Parent) -Parent
Push-Location $repo
try {
  if (-not $Tag) {
    $sha = (git rev-parse --short HEAD 2>$null)
    if (-not $sha) { $sha = 'local' }
    $Tag = "db-tools-$((Get-Date -Format 'yyyyMMdd'))-$sha"
  }
  if (-not $Registry -or -not $Prefix) {
    $terraform = (Get-Command terraform -ErrorAction SilentlyContinue).Source
    if (-not $terraform) { $terraform = 'C:\Users\ojaswa\.local\bin\terraform.exe' }
    Push-Location "$repo\infra\terraform"
    try {
      $urls = & $terraform output -json 2>$null | ConvertFrom-Json
      $apiUrl = $urls.ecr_repository_url.value
    } finally {
      Pop-Location
    }
    if ($apiUrl) {
      $Registry = ($apiUrl -split '/')[0]
      $Prefix = ($apiUrl -split '/')[1] -replace '-api$', ''
    }
  }
  if (-not $Registry -or -not $Prefix) { throw 'Pass -Registry and -Prefix (or apply the ECR repositories first).' }

  Write-Host "building hrms-db-tools:$Tag"
  docker build -f db/Dockerfile -t "hrms-db-tools:$Tag" .
  if ($LASTEXITCODE -ne 0) { throw 'the db-tools image build failed' }

  $password = aws ecr get-login-password --region $Region
  if ($LASTEXITCODE -ne 0) { throw 'aws ecr get-login-password failed' }
  $password | docker login --username AWS --password-stdin $Registry | Out-Null
  if ($LASTEXITCODE -ne 0) { throw 'docker login failed' }

  $apiRepo = "$Registry/$Prefix-api"
  docker tag "hrms-db-tools:$Tag" "$apiRepo`:$Tag"
  docker push "$apiRepo`:$Tag"
  if ($LASTEXITCODE -ne 0) { throw 'the db-tools image push failed' }
  Write-Host "pushed $apiRepo`:$Tag"
}
finally {
  Pop-Location
}
