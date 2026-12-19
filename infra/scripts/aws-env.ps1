# Export the AWS CLI's resolved credentials into this process's environment,
# so tools that do NOT read the AWS CLI's login cache (Terraform, the AWS SDKs
# behind `aws` subcommands that spawn helpers) can use the same identity.
#
# The AWS CLI v2.44 `aws login` session lives in the CLI's cache with a refresh
# token and rotates its short-lived keys; `aws configure export-credentials`
# resolves that (refreshing when needed) and returns the current session. The
# keys are written ONLY to process env vars - never printed, never written to
# disk. Re-run it (dot-source it) before a long operation: an exported session
# lasts about 15 minutes, while the CLI's own calls keep refreshing.
#
# Usage (dot-source):
#   . "$PSScriptRoot\aws-env.ps1"
if (-not $env:AWS_REGION) { $env:AWS_REGION = 'ap-south-1' }
if (-not $env:AWS_DEFAULT_REGION) { $env:AWS_DEFAULT_REGION = 'ap-south-1' }

# Drop any previously exported (possibly expired) session first: env vars win
# over the login cache, so a stale export would otherwise be exported again.
Remove-Item Env:AWS_ACCESS_KEY_ID -ErrorAction SilentlyContinue
Remove-Item Env:AWS_SECRET_ACCESS_KEY -ErrorAction SilentlyContinue
Remove-Item Env:AWS_SESSION_TOKEN -ErrorAction SilentlyContinue

$eap = $ErrorActionPreference
$ErrorActionPreference = 'Continue'
try {
  $raw = (& aws configure export-credentials --format process 2>$null | Out-String)
  $code = $LASTEXITCODE
}
finally {
  $ErrorActionPreference = $eap
}
if ($code -eq 0 -and $raw) {
  try { $c = $raw | ConvertFrom-Json } catch { $c = $null }
  if ($c -and $c.AccessKeyId -and $c.SecretAccessKey) {
    $env:AWS_ACCESS_KEY_ID = $c.AccessKeyId
    $env:AWS_SECRET_ACCESS_KEY = $c.SecretAccessKey
    if ($c.SessionToken) { $env:AWS_SESSION_TOKEN = $c.SessionToken }
  }
}
# If the CLI has static keys configured instead, the env vars are not needed:
# the SDKs read ~/.aws/credentials directly and the export above simply fails.
