# Run the deployment probes from inside the VPC.
#
# Two questions are answered here against the LIVE deployment, not a local
# database:
#
#   1. Can a failed payroll run record that it failed? (Migration 0035 dropped
#      FAILED from the status constraint; 0048 restores it.)
#   2. Is the session cookie refused by the server, or dropped by the browser?
#
# The session secret is fetched here and passed to the task as an environment
# override. It is never printed and never written to disk.
#
# Usage:
#   .\tools\session-probe\run.ps1
#   .\tools\session-probe\run.ps1 -ApiUrl 'https://d2fra7jilxrhj8.cloudfront.net'
[CmdletBinding()]
param(
  [string]$Region = 'ap-south-1',
  [string]$SecretId = 'hrms-prod/session-secret',
  [string]$ApiUrl = 'https://d2fra7jilxrhj8.cloudfront.net',
  [string]$Prefix = 'hrms-prod'
)

$ErrorActionPreference = 'Stop'
$repo = Split-Path (Split-Path $PSScriptRoot -Parent) -Parent
Set-Location $repo
. "$repo\infra\scripts\aws-env.ps1"

$secret = aws secretsmanager get-secret-value --secret-id $SecretId --query 'SecretString' --output text 2>$null
if (-not $secret) {
  throw "could not read the session secret '$SecretId' - is the AWS session alive? (aws login)"
}
Write-Host "session secret fetched (length $($secret.Length), not printed)"

# The program is passed base64 so that nothing has to survive a shell's or
# PowerShell's argument splitting: the command that reaches `sh -c` carries no
# spaces inside a quoted string.
$src = [System.IO.File]::ReadAllText((Join-Path $PSScriptRoot 'probe.cjs'))
$b64 = [Convert]::ToBase64String([System.Text.Encoding]::UTF8.GetBytes($src))
$cmd = 'node -e "eval(Buffer.from(process.env.PROBE_SCRIPT,' + "'base64'" + ').toString())"'

& "$repo\infra\scripts\run-db-task.ps1" -Region $Region -Command $cmd -EnvironmentOverride @{
  PROBE_SCRIPT         = $b64
  PROBE_SESSION_SECRET = $secret
  PROBE_API_URL        = $ApiUrl
}
Write-Host "exit=$LASTEXITCODE"
