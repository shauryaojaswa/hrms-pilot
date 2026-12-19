<#
.SYNOPSIS
  Create the first real Cognito user for the pilot, with the tenant and the
  roles the API reads (Windows).

.DESCRIPTION
  The API takes the tenant and the roles ONLY from the verified token's
  `custom:tenant_id` and `custom:roles` claims (apps/api/src/auth/
  tenant-claims.ts). Cognito can only issue a claim the pool declares, so the
  pool declares both as custom attributes (infra/terraform/cognito.tf) and this
  script sets them on the user.

  There is no self-service signup or invite screen in the product yet - that is
  a product gap, not a deployment detail - so the first user is created with
  the CLI. The password is NOT printed and NOT stored: pass it in, or let the
  script generate one and write it to a file only the operator can read.

  The tenant id must already exist: run the seed (infra/scripts/run-db-task.ps1
  -Command 'node db/scripts/seed-demo.mjs') or onboard a client, and pass the
  tenant id it prints.

.EXAMPLE
  .\infra\scripts\create-test-user.ps1 -TenantId <uuid> -Email pilot@example.com
#>
[CmdletBinding()]
param(
  [Parameter(Mandatory = $true)]
  [ValidatePattern('^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$')]
  [string]$TenantId,
  [Parameter(Mandatory = $true)]
  [string]$Email,
  [string]$Username = '',
  [string]$Password = '',
  [string]$Region = 'ap-south-1',
  # Every role the API checks. Deny-by-default means a missing role is a
  # refused request, so the pilot user gets the full set.
  [string]$Roles = 'hr.view,hr.write,payroll.view,payroll.run,payroll.approve,payroll.export,payroll.bank'
)

$ErrorActionPreference = 'Stop'
. "$PSScriptRoot\aws-env.ps1"
$repo = Split-Path (Split-Path $PSScriptRoot -Parent) -Parent

Push-Location (Join-Path $repo 'infra\terraform')
try {
  $terraform = (Get-Command terraform -ErrorAction SilentlyContinue).Source
  if (-not $terraform) { $terraform = 'C:\Users\ojaswa\.local\bin\terraform.exe' }
  $pool = (& $terraform output -raw cognito_user_pool_id).Trim()
} finally { Pop-Location }
if (-not $pool) { throw 'cognito_user_pool_id is empty - has the full apply run?' }

if (-not $Username) { $Username = $Email }

# The password: generated if not given, never printed.
$generated = $false
if (-not $Password) {
  $alphabet = 'abcdefghijkmnopqrstuvwxyzABCDEFGHJKLMNPQRSTUVWXYZ23456789!@#$%^&*'
  $bytes = New-Object 'System.Byte[]' 24
  [System.Security.Cryptography.RandomNumberGenerator]::Fill($bytes)
  $Password = -join ($bytes | ForEach-Object { $alphabet[$_ % $alphabet.Length] })
  $generated = $true
}
# Cognito's policy wants an upper, a lower, a digit and a symbol; a random
# password can miss one, so make sure it has all four.
if ($Password -notmatch '[a-z]') { $Password += 'a' }
if ($Password -notmatch '[A-Z]') { $Password += 'B' }
if ($Password -notmatch '[0-9]') { $Password += '7' }
if ($Password -notmatch '[^A-Za-z0-9]') { $Password += '!' }

Write-Host "pool      : $pool"
Write-Host "user      : $Username"
Write-Host "tenant    : $TenantId"
Write-Host "roles     : $Roles"

# Create (or update) the user. The attributes are set on the same call, so a
# user is never left in the pool without a tenant - which is a user who signs
# in and is refused by every request.
$existing = aws cognito-idp list-users --region $Region --user-pool-id $pool `
  --filter "email = `"$Email`"" --query 'Users[].Username' --output text 2>$null | Out-String
$created = $false
if ($existing -and $existing.Trim() -and $existing.Trim() -ne 'None') {
  Write-Host 'the user already exists - updating its attributes and password'
  aws cognito-idp admin-update-user-attributes --region $Region --user-pool-id $pool --username $Username `
    --user-attributes Name=email,Value=$Email Name=email_verified,Value=true `
      Name=custom:tenant_id,Value=$TenantId Name=custom:roles,Value=$Roles | Out-Null
  if ($LASTEXITCODE -ne 0) { throw 'admin-update-user-attributes failed' }
}
else {
  aws cognito-idp admin-create-user --region $Region --user-pool-id $pool --username $Username `
    --user-attributes Name=email,Value=$Email Name=email_verified,Value=true `
      Name=custom:tenant_id,Value=$TenantId Name=custom:roles,Value=$Roles `
    --message-action SUPPRESS | Out-Null
  if ($LASTEXITCODE -ne 0) { throw 'admin-create-user failed' }
  $created = $true
}

aws cognito-idp admin-set-user-password --region $Region --user-pool-id $pool --username $Username `
  --password $Password --permanent | Out-Null
if ($LASTEXITCODE -ne 0) { throw 'admin-set-user-password failed' }

if ($generated) {
  # Written to a file, never to the console: a password in a terminal is a
  # password in a screenshot, a shell history and a terminal scrollback.
  $path = Join-Path ([System.IO.Path]::GetTempPath()) "hrms-pilot-$($Username -replace '[^A-Za-z0-9]','').txt"
  Set-Content -Path $path -Value "email: $Email`nusername: $Username`npassword: $Password" -Encoding utf8
  Write-Host "created  : $created"
  Write-Host "password : written to $path (not printed)"
}
else {
  Write-Host "created  : $created"
  Write-Host 'password : the one you passed (not printed)'
}

Write-Host ''
Write-Host 'sign in at the web app with this email and password.'
