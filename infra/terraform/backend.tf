# ---------------------------------------------------------------------------
# The remote state backend.
#
# An empty `backend "s3" {}` block declares WHICH backend, not its values:
# the values live in `backend.hcl`, written by
# `infra/scripts/bootstrap-backend.sh` (or the .ps1), and never committed
# because they name a bucket that exists only in this AWS account.
#
# Declaring the backend here is deliberate. Without it, `terraform init` in this
# directory silently succeeds with a LOCAL state file - and a local state file
# for a stack that holds a database, KMS keys and payroll secrets is one lost
# laptop away from losing the record of what exists, with no locking to stop
# two applies from corrupting it.
#
#   terraform init -backend-config=backend.hcl
#
# `terraform init -backend=false` (used by the CI lint job) skips the backend
# entirely and is unaffected.
# ---------------------------------------------------------------------------
terraform {
  backend "s3" {}
}
