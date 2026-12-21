<#
.SYNOPSIS
  Build the two container images and push them to ECR (Windows).

.DESCRIPTION
  The CI's deploy job does this with OIDC and no keys. That job has never run
  on this repository - there is no remote - so the pilot's first deploy is done
  from here, with the credentials the operator already configured.

  There are TWO images, not three: the API and the worker run the SAME image
  with a different command (infra/terraform/ecs.tf), and the web app has its
  own.

  The ECR repositories are created BY Terraform, and the ECS services need the
  image to exist before they can start. So the first deploy is staged:

    1. terraform apply -target=aws_ecr_repository.api -target=aws_ecr_repository.web
    2. .\infra\scripts\push-images.ps1
    3. terraform apply   (everything else)

  The tag is immutable (the repository is IMMUTABLE), so it must never be
  reused: the default is the date and the short commit sha.

.EXAMPLE
  .\infra\scripts\push-images.ps1
  .\infra\scripts\push-images.ps1 -Prefix hrms-prod -Registry 123456789012.dkr.ecr.ap-south-1.amazonaws.com
#>
[CmdletBinding()]
param(
  [string]$Region = 'ap-south-1',
  [string]$Prefix = '',
  [string]$Registry = '',
  [string]$Tag = '',
  # NEXT_PUBLIC_* values are baked into the Next.js bundle at BUILD time. A web
  # image built without these carries `dev` auth and localhost as the API - the
  # first production-shaped build would show the dev sign-in form and point the
  # browser at its own laptop. So the public API URL is required, and the mode
  # is `jwt` unless a caller says otherwise.
  [string]$ApiBaseUrl = '',
  [string]$WebAuthMode = 'jwt'
)

# 'Continue', not 'Stop': on Windows PowerShell 5.1 any bytes a NATIVE command
# writes to stderr arrive as an ErrorRecord, and 'Stop' turns the first of them
# into a fatal error. Docker writes its build progress there, so 'Stop' aborted
# a perfectly healthy build at its first progress line (it did exactly that
# mid-deploy). Native failures are not hidden by this: every call below checks
# $LASTEXITCODE and throws.
$ErrorActionPreference = 'Continue'
$repo = Split-Path (Split-Path $PSScriptRoot -Parent) -Parent
Push-Location $repo

if (-not $ApiBaseUrl) {
  throw 'Pass -ApiBaseUrl (the public API URL the browser uses, e.g. https://api.example.com or the CloudFront hostname). It is baked into the web bundle at build time.'
}

try {
  if (-not $Tag) {
    $sha = (git rev-parse --short HEAD 2>$null)
    if (-not $sha) { $sha = 'local' }
    $Tag = "v1-$((Get-Date -Format 'yyyyMMdd'))-$sha"
  }

  # The registry and the prefix come from Terraform when it is available, so
  # the operator does not have to copy them by hand and get them wrong.
  if (-not $Registry -or -not $Prefix) {
    Write-Host 'reading the ECR repositories from the Terraform state'
    $terraform = (Get-Command terraform -ErrorAction SilentlyContinue).Source
    if (-not $terraform) { $terraform = 'C:\Users\ojaswa\.local\bin\terraform.exe' }
    Push-Location "$repo\infra\terraform"
    try {
      $urls = & $terraform output -json 2>$null | ConvertFrom-Json
      $apiUrl = $urls.ecr_repository_url.value
      $webUrl = $urls.ecr_web_repository_url.value
    } finally {
      Pop-Location
    }
    if ($apiUrl) {
      $Registry = ($apiUrl -split '/')[0]
      $Prefix = ($apiUrl -split '/')[1] -replace '-api$', ''
    }
    if ($webUrl) {
      $Registry = ($webUrl -split '/')[0]
      $Prefix = ($webUrl -split '/')[1] -replace '-web$', ''
    }
  }

  if (-not $Registry -or -not $Prefix) {
    throw 'the ECR registry and the repository prefix could not be read. Pass -Registry and -Prefix.'
  }

  Write-Host "registry : $Registry"
  Write-Host "prefix   : $Prefix"
  Write-Host "tag      : $Tag"
  Write-Host ''

  Write-Host 'logging in to ECR'
  $password = aws ecr get-login-password --region $Region
  if ($LASTEXITCODE -ne 0) { throw 'aws ecr get-login-password failed - are the credentials configured?' }
  $password | docker login --username AWS --password-stdin $Registry
  if ($LASTEXITCODE -ne 0) { throw 'docker login failed' }

  Write-Host ''
  Write-Host 'building the api/worker image'
  docker build --build-arg APP=api -t "hrms-api:$Tag" .
  if ($LASTEXITCODE -ne 0) { throw 'the api image build failed' }

  Write-Host 'building the web image'
  Write-Host "  NEXT_PUBLIC_API_BASE_URL = $ApiBaseUrl"
  Write-Host "  NEXT_PUBLIC_AUTH_MODE    = $WebAuthMode"
  docker build -f apps/web/Dockerfile `
    --build-arg "NEXT_PUBLIC_API_BASE_URL=$ApiBaseUrl" `
    --build-arg "NEXT_PUBLIC_AUTH_MODE=$WebAuthMode" `
    -t "hrms-web:$Tag" .
  if ($LASTEXITCODE -ne 0) { throw 'the web image build failed' }

  Write-Host ''
  Write-Host 'pushing'
  $apiRepo = "$Registry/$Prefix-api"
  $webRepo = "$Registry/$Prefix-web"
  docker tag "hrms-api:$Tag" "$apiRepo`:$Tag"
  docker push "$apiRepo`:$Tag"
  if ($LASTEXITCODE -ne 0) { throw 'the api image push failed' }
  docker tag "hrms-web:$Tag" "$webRepo`:$Tag"
  docker push "$webRepo`:$Tag"
  if ($LASTEXITCODE -ne 0) { throw 'the web image push failed' }

  Write-Host ''
  Write-Host 'pushed. Put these in infra/terraform/envs/prod.tfvars:'
  Write-Host "  image_tag     = `"$Tag`""
  Write-Host "  web_image_tag = `"$Tag`""
}
finally {
  Pop-Location
}
