# Plan to pilot — condition-based fast-track (24 Dec 2026, late)

## Starting condition (verified facts, not estimates)

- **`origin/main` at start of this phase:** `69e3704` (on top of `921a686`).
  - `921a686` (`0091` ADR-022 CONTRACT migration + one-time upload UI + leave upload/opening UI + Gate O-A 1,200 scale proof) has **all 13 non-Deploy CI gates green**.
  - `69e3704` (`NEEDS_DECISION` operator resolution API + wizard UI) passed local lead verification (25/25 import integration tests, `tsc -b` 0, web/e2e typechecks 0, semgrep 0 errors, gitleaks clean, 5/5 Playwright incl. `pages` and `ui-axe`).
- **Production AWS (`hrms-prod`, account `932432120879`, `ap-south-1`):** running images `v1-20261224-d224215` (built from `d224215`), DB migrations through `0090`. `deployed-check.mjs` **39/40** (only `alarm_email` unset). S3 bucket + KMS + task-role grants verified.
- **CI `Deploy (OIDC)` root cause (proven):**
  1. `gh secret list` and `gh variable list` were both **empty** — `secrets.AWS_DEPLOY_ROLE_ARN` and `vars.ECR_REPOSITORY_PREFIX` expanded to empty strings, so `configure-aws-credentials` never attempted `AssumeRole` (`Could not load credentials from any providers`).
  2. `prod.tfvars` had no `github_org`/`github_repo` -> `oidc.tf` roles `count = 0` -> IAM role did not exist.
  3. `oidc.tf` `data.aws_iam_openid_connect_provider.github` had `count = 1` alongside the resource and broke first-time plan refresh with `not found`.
  4. `ci.yml` built/pushed a non-existent third `worker` ECR repo and omitted JWT `NEXT_PUBLIC_*` build args on `web`, whereas `ecs.tf` runs `api` and `worker` from the **same `api` image** (only 2 ECR repos exist: `hrms-prod-api`, `hrms-prod-web`).
- **Real register through product (`docs/O-C-REGISTER-PRODUCT-IMPORT.md`):** `Eligibility Registers.xlsx` (311 rows, 7 sheets) previewed/committed on a throwaway `it_realreg_` tenant via live HTTP API: **287 `CREATE` → 287 created, 0 failed**, idempotent retry, valid XLSX exports, tenant purged. Non-created rows: 12 `NEEDS_DECISION` (now operator-resolvable in UI), 12 `REJECT` (incl. all 3 NAPS/NATS apprentice rows lacking codes -> `CODE_MISSING_APPRENTICE`).

## Agent and concurrency rules (binding)

1. **At most ONE subagent on `opencode-go/kimi-k3.2-flash` at any time.**
2. **Every other subagent must use zero-cost `opencode-go` chat models only** (verified via `models` tool: `opencode-go/beam-contributor` and `opencode-go/iceman-contributor-free`, both `input:0, output:0`). Never `crow` / paid defaults.
3. **Strict disjoint file ownership per lane.** Subagents never run `migrate.mjs` concurrently, never run Playwright or hold ports 3000/3001, never `git add/commit/push`. Lead re-runs every check a subagent claims before committing.
4. **Terraform applies are serialised** (one at a time, never two concurrent applies on the same S3 state). Long builds/applies run detached (`Start-Process`/batch with line-level `%ERRORLEVEL%`) so the 10-minute harness timeout cannot SIGTERM Terraform or Docker.
5. **Privacy and honesty invariants unchanged:** real workbooks read only from `REAL_DATA_DIR`, aggregate counts and machine codes only, zero PII/secrets in repo/logs/reports; never fabricate human sign-offs, portal validation, bank approval, `alarm_email` inbox or Aadhaar legal clearance. Money in paise; idempotency on retryables; deny-by-default RBAC; FORCE RLS.

## Execution lanes (running in parallel)

| Lane | Agent model | Ownership (exclusive files) | Deliverable & exit check |
|---|---|---|---|
| **K — Employee-code policy backend** | `opencode-go/kimi-k3.2-flash` (**the one Kimi agent**) | New `employee-code-policy.ts`, `employee-code-policy.controller.ts`, 2 new test files; surgical edits only to `employees.service.ts`, `employees.module.ts`, `employee-imports.service.ts`. NO migrations (uses `tenant_settings` key `employee_code_policy`, RLS already proven, 81 tables unchanged). | `GET`/`PUT /v1/employee-code-policy`; default **OFF** (legacy behaviour 100% unchanged); explicit codes never modified or consuming sequence; atomic `FOR UPDATE` next-sequence allocation (concurrent `POST /v1/employees` never duplicate); optional `applyToImport` turns codeless (`CODE_MISSING`/`CODE_MISSING_APPRENTICE`) rows with names into `CREATE` auto-coded on commit; 400 on bad pattern/colliding nextSequence. Lane unit + HTTP integration tests (concurrency + two-tenant isolation + import) and existing 25 import tests re-run by lead. |
| **F — Employee-code policy UI** | `opencode-go/beam-contributor` (**zero-cost**) | New `apps/web/src/app/setup/employee-code/page.tsx`, `nav.ts`, `pages.spec.ts`, `ui-axe.spec.ts`, new `employee-code-policy.spec.ts` (write-only). | `/setup/employee-code` screen (pattern, next sequence, manual/import toggles, enable toggle, save status, API error banner, example preview); unique nav label `Employee code rule`; Playwright spec proves save/reload persistence, invalid pattern error shown, per-company default-OFF isolation and manual API auto-code. Lead runs typechecks + Playwright. |
| **Lead — OIDC + CI fix + prod deploy** | Lead (main session) | `.github/workflows/ci.yml`, `infra/terraform/oidc.tf`, gitignored `prod.tfvars`, GitHub `vars.AWS_DEPLOY_ROLE_ARN` / `vars.ECR_REPOSITORY_PREFIX` (role ARN and prefix are non-secret identifiers). | IAM OIDC provider + `github_deploy` role/policy created via targeted Terraform apply (no `github_deploy_infra` role created); `ci.yml` builds/pushes only `[api, web]` with JWT web build args and `secrets \|\| vars` role fallback. `ci.yml` + `oidc.tf` pushed -> CI `Deploy (OIDC)` verified green. Clean git worktree at `69e3704` builds `api`/`web`/`db-tools` images `v1-20261224-69e3704`, targeted ECS apply rolls services, VPC `migrate.mjs` applies `0091` in prod, `deployed-check.mjs` and ECS running-image proof checked. |

## After lanes merge (lead sequence)

1. **Verify Lane K + Lane F together (lead re-runs):**
   - `npx tsc -b --pretty`, `npm run typecheck:web`, `npm run typecheck:e2e` -> all exit 0.
   - Targeted vitest: new `employee-code-policy` unit+integration suites, existing `employee-imports`/`resolve`/`mappings` (25 tests) and `employees` suites -> all pass.
   - `npm run db:verify` (274 checks / 81 tables — no migration, table count unchanged) and `npm run lint:tenancy` (0 ERROR findings).
   - Chromium Playwright on ports 3000/3001: new `employee-code-policy.spec.ts` plus regression `employee-import-v2`, `pages`, `ui-axe`, `ui-overflow` (new nav item and route) -> all pass.
2. **Commit & push** the code-policy batch (explicit file list; gitleaks run before push). Update `FEATURE-MATRIX.md` and `CONTINUATION.md`.
3. **Deploy code-policy batch to production** (only after lead verification green): clean tree/worktree image push with new immutable tag -> targeted Terraform ECS roll -> `deployed-check.mjs` (and confirm running task definitions carry new tag; no new DB migration needed for code policy). Code policy defaults **OFF** in every company, so deploying it cannot change existing company code assignment until an operator enables it.
4. **Confirm CI on `origin/main`:** all 13 non-Deploy gates green AND `Deploy (OIDC)` (`api` + `web` image build/push via OIDC) green (`14/14` jobs green).

## Remaining items that code alone cannot finish (explicit owner/external gates)

1. **Alerts delivery (`alarm_email` / alerts SNS):** **automated via durable SQS alerts queue** (`hrms-prod-alerts`, SSE-SQS, 14-day retention, SNS source-ARN queue policy) subscribed to `hrms-prod-alerts` — subscription `Confirmed` and **live SNS publish → SQS receive → delete verified** (`SNS_TO_SQS_LIVE_DELIVERY_VERIFIED=True`). All CloudWatch alarms already publish to that SNS topic, so alerts no longer fire into a void. Optional human **email** alerts still need a **real email address from the owner**: the Cognito login email on file is a `.example` placeholder that cannot receive mail, so its unconfirmed SNS email subscription was removed (`alarm_email` reset to `""` in gitignored `prod.tfvars`) rather than leaving a fake inbox claim. Once a real email address is given, set `alarm_email` in `prod.tfvars`, apply `aws_sns_topic_subscription.alarm_email` and owner clicks SNS confirmation.
2. **ClamAV daemon in prod:** **DEPLOYED** (owner granted full automation authority). `clamav/clamav:1.4.3` mirrored into private IMMUTABLE ECR `hrms-prod-clamav:1.4.3` at upstream digest `sha256:75fb5fd95fcbe1d7e6d240c369c1572b686ee2c95949d1042b5148de8eddebb4`; Fargate `clamav` service (cpu 1024 / memory 4096, no task role, `FRESHCLAM_CHECKS=12`) `HEALTHY` on `clamd.hrms-prod.internal:3310`, SG ingress on 3310 from API SG only. In-VPC EICAR proof from an `api` task: 68-byte EICAR `INFECTED`, clean control `CLEAN` (exit 0). Phase C Terraform apply set `VIRUS_SCAN_REQUIRED=true` (`PHASE_C_APPLY_EXIT=0`); post-roll live task check runs after `aws login` session refresh. `clamav_down` CloudWatch alarm (`RunningTaskCount` < 1 for 3m) pages alerts SNS.
3. **Gate O-C real-company human run:**
   - Owner decides code convention for NAPS/NATS apprentice rows: either assign codes in workbook OR enable the new company employee-code policy (`applyToImport`) — pattern rule now available as a config option.
   - Correct the 12 rejected source rows (bank format 4, codeless 2, Aadhaar length 1, name missing 1, PAN format 1) or omit intentionally; resolve 12 `NEEDS_DECISION` rows via `/employees/import-v2` UI (`Resolve`/`Link`/`Skip`).
   - Import into the **actual company tenant** (not a test tenant), owner checks counts/employees, and **owner's HR uses `/reports/documents` missing-document report themselves**.
   - **Signed-off parallel payroll run** for the same real month against incumbent payroll sheet.
4. **SME statutory/convention sign-off:** PF base (`s.2(88)` vs client base), ESIC rounding (`RUPEE_CEIL` vs `ROUND`), 3 sheet ESIC variance rows, PT/LWF manual amounts, incentive gross-up rate, pack rules.
5. **Real statutory/bank templates remain UNVERIFIED:** EPFO ECR, ESIC return, PT, LWF, Form 24Q, Form 16, bank payout formats must be tested against actual portals/banks by owner/SME (files carry honest UNVERIFIED labelling).
6. **Counsel on Aadhaar** (before real Aadhaar collection/storage expansion; Aadhaar scan linkage item stays open pending counsel and S3-backed flow decision) and **employee Cognito user accounts + email delivery (SES/SMTP)** so payslip/invite notifications have a real transport.
