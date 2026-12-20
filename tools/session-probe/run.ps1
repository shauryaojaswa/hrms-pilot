# Run the deployment probes from inside the VPC.
#
# Two questions are answered here against the LIVE deployment, not a local
# database:
#
#   1. Can a failed payroll run record that it failed? (Migration 0035 dropped
#      FAILED from the status constraint; 0048 restores it.)
#   2. Is the session cookie refused by the server, or dropped by the browser?
#
# The program ships IN the db-tools image (db/scripts/probe-session.cjs), so the
# only thing passed through the environment is the session secret and the API
# URL. That matters: an ECS container override is capped at 8192 bytes, and a
# base64 program does not fit in it.
#
# The session secret is fetched here and passed as an environment override. It
# is never printed and never written to disk.
#
# Usage:
#   .\tools\session-probe\run.ps1
#   .\tools\session-probe\run.ps1 -ApiUrl 'https://d2fra7jilxrhj8.cloudfront.net'
[CmdletBinding()]
param(
  [string]$Region = 'ap-south-1',
  [string]$SecretId = 'hrms-prod/session-secret',
  [string]$ApiUrl = 'https://d2fra7jilxrhj8.cloudfront.net'
)

$ErrorActionPreference = 'Stop'
$repo = Split-Path (Split-Path $PSScriptRoot -Parent) -Parent
Set-Location $repo
. "$repo\infra\scripts\aws-env.ps1"

$raw = aws secretsmanager get-secret-value --secret-id $SecretId --query 'SecretString' --output text 2>$null
if (-not $raw) {
  throw "could not read the session secret '$SecretId' - is the AWS session alive? (aws login)"
}
# The secret is a JSON DOCUMENT: {"SESSION_SECRET": "..."}. Signing with the
# document instead of the value inside it produces a cookie the API cannot
# verify - and the API would then be blamed for refusing a cookie it never
# signed. Take the value out.
$secret = $raw | ConvertFrom-Json
if ($secret.PSObject.Properties.Name -contains 'SESSION_SECRET') {
  $secret = [string]$secret.SESSION_SECRET
}
if (-not $secret) { throw "the secret '$SecretId' has no SESSION_SECRET in it" }
Write-Host "session secret fetched (length $($secret.Length), not printed)"

& "$repo\infra\scripts\run-db-task.ps1" -Region $Region `
  -Command 'node db/scripts/probe-session.cjs' `
  -EnvironmentOverride @{
    PROBE_SESSION_SECRET = $secret
    PROBE_API_URL        = $ApiUrl
  }
Write-Host "exit=$LASTEXITCODE"
