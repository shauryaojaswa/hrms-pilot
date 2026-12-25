# Continuation - read this first

Everything needed to resume in one place: what is built, what is verified, how to run it,
what is left before the pilot, and what is deliberately unfinished. Written 17 Dec 2026,
updated 24 Dec 2026.

---

## Production deployment record (24 Dec 2026 — DEPLOYED, latest rollout below)

- **Current deployed tag:** `v1-20261224-6d17851` (built and pushed from a clean detached git worktree at commit `6d17851`, contains SMTP/SES transport code, bulk login invites UI, upload-only links, operator bootstrap session and code-policy rule default OFF). ECS `api`, `worker` (same `api` image) and `web` (`hrms-prod-web:v1-20261224-6d17851`) all verified `running=1/1` after `aws ecs wait services-stable` (`BATCH3_ECS_WAIT_EXIT=0`) and `BATCH3_RUNNING_TAGS_VERIFIED=True` (`db-tools` task def `:20` unchanged on `db-tools-20261224-69e3704`, `db_tools_image_tag` in `prod.tfvars` clean). Edge `/health` verified `{"status":"ok"}` on the new container (`uptimeSeconds` ~299). `deployed-check.mjs` **39/40 PASS** (only `alarm_email`), **87 migrations** (`0091` live). Earlier rollouts this session: `v1-20261224-69e3704` (first applied `0091`) and `v1-20261224-6f1e95f` (code policy).
- **Migrations in prod VPC:** **`0091_payroll_period_key_contract.sql` applied** via `run-db-task.ps1` (`applying 0091 ... ok`, `applied 1 migration(s)`, task exit 0). `deployed-check.mjs` confirms **`87` migrations** and `87` tables in `schema_migrations`/DB.
- **`deployed-check.mjs`:** **39/40 PASS** — only `alarm_email` unset (alerts SNS topic subscriber missing). Deny-by-default 401, CORS origin, Cognito callback, TLS, S3 bucket/KMS and ECS health all pass.
- **Latest rollout `v1-20261224-6d17851` CI and operator access (24 Dec late — verified):** CI run **`51634092540`** on commit `6d17851` finished **`conclusion=success` (`WATCH_EXIT=0`) — all 16 jobs `success`** on fresh push (`Verify`, Playwright with new invite/upload specs, `Deploy (OIDC)` api+web via OIDC, semgrep/gitleaks, Terraform fmt+validate with `email.tf`, DB verify, squawk, container builds). Owner's single existing Cognito user registered into prod `platform_operators` via guarded VPC task (`PROD_PLATFORM_OPERATORS_TOTAL=1 OWNER_ACTIVE_ROWS=1`, exit 0, `ON CONFLICT (cognito_sub) DO NOTHING` idempotent, `sub` passed via `-EnvironmentOverride` and never printed). Production is ready for owner sign-in at `https://d2fra7jilxrhj8.cloudfront.net/login` → `/companies` to create the first company. Live prod sign-in smoke verified in real Chromium (`PROD_LOGIN_SMOKE_PASS=true`, no credentials entered): `/login` 200 with `Continue with your work account` and `Redeem my invite code` buttons visible; clicking work sign-in reached real Cognito Hosted UI (`hrms-prod-932432120879.auth.ap-south-1.amazoncognito.com/login`) rendering email/password form with `Need an account? Sign up` link present. Runbook `docs/EMPLOYEE-LOGIN-AND-EMAIL-RUNBOOK.md` also notes `aws_iam_policy.ecs_execution` must be included in the targeted apply `-target` list when adding new SMTP secret ARNs (execution role policy uses explicit ARN list, not `*`). Live email sending remains OFF by design until owner verifies an SES sender identity (SMTP credentials are now already staged in Secrets Manager — see next bullet).

- **Full-authority automation pass (24 Dec late — verified live AWS facts):**
  - **Alerts (SNS→SQS durable queue):** created SQS queue `hrms-prod-alerts` (SSE-SQS, 14-day retention, `VisibilityTimeout=60`, queue policy `sqs:SendMessage` restricted by `aws:SourceArn` to `hrms-prod-alerts` SNS topic), subscribed to SNS topic — subscription `Confirmed` — and proved a real `sns publish` marker arrived on SQS, was received and deleted (`SNS_TO_SQS_LIVE_DELIVERY_VERIFIED=True`). All existing CloudWatch alarms already publish to that topic, so alarms now have a real confirmed subscriber instead of firing into a void. Found owner's Cognito `email` attribute is a `.example` placeholder (`pilot@hrhq.example`) that **cannot receive email**: removed the unconfirmed SNS email subscription and reset `alarm_email = ""` in gitignored `prod.tfvars` rather than leaving a fake inbox. A human email recipient for alerts still requires a real inbox email from the owner (SNS `ListSubscriptionsByTopic` may still display an unconfirmed `PendingConfirmation` row with no ARN until AWS's unconfirmed-subscription expiry — SNS never delivers notification bodies to unconfirmed email subscriptions).
  - **SES SMTP credentials staged and live-AUTH proven:** Terraform `email.tf` added `aws_iam_user.ses_smtp` (`hrms-prod-ses-smtp`, `/hrms/`, inline policy only `ses:SendRawEmail` + `ses:SendEmail`), `aws_secretsmanager_secret.smtp_user` (`hrms-prod/smtp-user`) and `smtp_password` (`hrms-prod/smtp-password`), and effective-ARN locals so `notification_provider` auto-resolves secret ARNs and execution-role read IAM when turned on (secret containers only in state; values written via `put-secret-value`). Created exactly 1 active access key out-of-band, derived SMTP password via official AWS algorithm (`VERSION=0x04`, 5-round HMAC-SHA256 chain including `ap-south-1`, cross-checked byte-identical between PowerShell and AWS's official Python code), and verified **live STARTTLS `AUTH LOGIN` on `email-smtp.ap-south-1.amazonaws.com:587` → `235`** (`QUIT` before `MAIL FROM`, zero emails sent; attempt 1 got `535` during new-key IAM propagation, attempt 2 got `235`). `simulate-principal-policy` `ses:SendRawEmail` = `allowed`; `GetSecretValue` round-trip match `True/True`. Secrets never printed and temp files deleted.
  - **SES bounce protection + production access review (`DENIED` on live readback 25 Dec):** enabled and verified account-level suppression `SuppressedReasons = [BOUNCE, COMPLAINT]` (`sesv2 put-account-suppression-attributes` + `get-account` readback). Submitted factual `sesv2 put-account-details` production-access request (`TRANSACTIONAL`, `EN`, `https://d2fra7jilxrhj8.cloudfront.net`, `ProductionAccessEnabled = true`): initially `PENDING`, then AWS review returned **`DENIED`** (`ReviewDetails.Status = DENIED`, `ProductionAccessEnabled = false`, measured live via `get-account`). Do NOT claim production access granted. Weak points in our submission (unverified causes — AWS denial email not readable on Free Tier support plan): `AdditionalContactEmailAddresses` used the account's `.example` Cognito placeholder (undeliverable), `Identities` = 0 (no verified sending domain), and WebsiteURL was a raw CloudFront hostname. Path forward: prove real delivery inside **SES sandbox** to an individually verified recipient inbox once owner verifies a sender email (one link click), and reapply for production access later with a real verified sending domain + DKIM, real contact inbox email and proper site URL. **SES configuration set + event pipeline DEPLOYED and verified:** `infra/terraform/ses-events.tf` (`hrms-prod-transactional` with `suppression_options = [BOUNCE, COMPLAINT]`, reputation metrics on) + event destination `BOUNCE,COMPLAINT,DELIVERY,REJECT` (`enabled=true`, verified via `get-configuration-set-event-destinations` count=1) → SNS `hrms-prod-ses-events` (SES principal `Publish` policy with `aws:SourceAccount` condition) → SQS `hrms-prod-ses-events` (SSE-SQS, 14-day retention, confirmed subscription) — live SNS publish → SQS receive → delete verified (`SES_EVENTS_SNS_TO_SQS_VERIFIED=True`). Attach to a future verified identity via `put-email-identity-configuration-set-attributes` (in runbook Step B; identity default config set needs no code change).
  - **ClamAV deployed, fail-closed and EICAR-proven in prod VPC (`40/40` `deployed-check` green):** `infra/terraform/clamav.tf` (CI on `9375018` 16/16 green; commit `65eeb0e` CI green). Mirrored `clamav/clamav:1.4.3` to private IMMUTABLE ECR `hrms-prod-clamav:1.4.3` at upstream digest `sha256:75fb5fd95fcbe1d7e6d240c369c1572b686ee2c95949d1042b5148de8eddebb4`. Fargate `clamav` service (`running=1/1`, container `HEALTHY`, Cloud Map `clamd.hrms-prod.internal:3310`, SG from API SG only, no task role, `FRESHCLAM_CHECKS=12`) live. In-VPC probe from an `api` task (exit 0): EICAR `INFECTED`, clean control `CLEAN`. Live `api` task definition `:26` verified `running=1/1` `HEALTHY` with `VIRUS_SCAN_REQUIRED=true` and `CLAMAV_HOST=clamd.hrms-prod.internal` (`POST_LOGIN_PHASE_C_LIVE_VERIFIED=True`), `services-stable` exit 0. `clamav_down` CloudWatch alarm (`hrms-prod-clamav-running-tasks-low`, `RunningTaskCount` < 1 for 3m) applied and verified with SNS action (`CLAMAV_ALARM_APPLY_EXIT=0`). **Alerts SNS→SQS:** SQS queue `hrms-prod-alerts` confirmed subscription verified intact (`Confirmed`, CloudTrail showed **0** `Unsubscribe`/`DeleteQueue` events — earlier "NO SUBSCRIBER" line was caused by frozen env credentials expiring mid-run in `aws` CLI). Official `deployed-check.mjs` with dynamic `credential_process` auth (`AWS_CONFIG_FILE=aws-tf-config`, no static credential env vars) passed **`40/40 checks passed` (`CLEAN_40_DEPLOYED_CHECK_EXIT=0`)** — all 7 portals incl. DB 87 migrations / 87 tables / app role no superuser/no bypassrls, alerts subscribers, Cognito, secure cookie, CORS. `tools/deployed-check.mjs` also improved to report `aws` CLI API failure honestly instead of printing "NO SUBSCRIBER" on non-zero exit (pass criteria unchanged). Cognito pool email settings measured for owner testing: `COGNITO_DEFAULT` built-in mailer (NOT SES — employee sign-up verification codes work today without SES verification), `AutoVerifiedAttributes=email`, `AllowAdminCreateUserOnly=false`, password policy min 12 with upper/lower/number/symbol, MFA optional.
  - **ECR image lifecycle bug found and fixed in prod (real operational issue):** `api`/`web` ECR lifecycle policy `Keep only last 10 images` with `tagStatus="any"` counted the **2 untagged attestation manifests** uploaded per Docker build push alongside the 1 tagged image — so only ~3 tagged images stayed in the 10-image window. Daily ECR sweep **expired `db-tools-20261224-69e3704`** (`db-tools` tasks failed `CannotPullContainerError: ... not found`, breaking migrations/`deployed-check` DB probe). Fixed `ecs.tf` lifecycle rules on both `api` and `web` to 3 priority rules: (1) `untagged` keep 5; (2) `tagged` with `tagPrefixList = ["v1-", "db-tools-"]` (and `["v1-"]` on web) keep 20 deployment tags never evicted by CI SHA pushes; (3) remaining `tagged` with `tagPatternList = ["*"]` keep 20 CI SHA tags (ECR rejects `tagged` rules without prefix/pattern list — fixed and applied, `LIFECYCLE_APPLY_EXIT=0`, `get-lifecycle-policy` verified 3 rules on both repos). Rebuilt `db-tools` from clean worktree at `65eeb0e` and pushed `hrms-prod-api:db-tools-20261225-65eeb0e` (digest `sha256:5fe74859...`); `prod.tfvars` `db_tools_image_tag` updated; `db_tools` task definition `:21` live and proven in VPC (`AGG_COUNT_RUN_EXIT=0`). Aggregate read-only prod DB counts (zero PII queried): `migrations=87`, **`tenants=1`, `employees=6`** — owner has already created a company and added 6 employees; left completely untouched. Read-only untargeted `terraform plan -lock=false -detailed-exitcode` reported **`0 to add, 2 to change, 0 to destroy`** (only `aws_db_parameter_group.main` and `aws_sesv2_configuration_set.transactional` in-place diffs — NOT applied blindly on live DB).
  - **`Deploy infrastructure` GitHub workflow + reviewer gate fixed properly:** previously failed on every `infra/**` push (run `51634092447` etc.) because push `plan` lacked `environment:` against `environment:production` IAM trust and had unconfigured `TFSTATE_*`/`AWS_DEPLOY_INFRA_ROLE_ARN`/`TFVARS_PROD_B64`. Fixed without weakening reviewer gate: removed `push` trigger (push-time offline `fmt`/`validate`/squawk/RLS/semgrep already in green `CI`); `workflow_dispatch` `plan` and `apply` both run inside `environment: production` (matching `github_deploy_infra` OIDC `sub` trust); `environment` input restricted to `prod` (only prod tfvars configured). Created `github_deploy_infra` IAM role + policy in AWS via Terraform (trust scoped to `sub` `...:environment:production` and `aud` `sts.amazonaws.com`). Created GitHub `production` environment verified with **1 required reviewer = repo owner `shauryaojaswa` (`77228040`)**, `can_admins_bypass=false`, `prevent_self_review` default false (so owner can approve own runs), custom branch policy restricted to `main`. Set repo vars `AWS_DEPLOY_INFRA_ROLE_ARN`, `TFSTATE_BUCKET`, `TFSTATE_KEY`, `TFSTATE_LOCK_TABLE` (all verified in `gh variable list`) and `TFVARS_PROD_B64` secret (from verified secret-free `prod.tfvars`, refreshed after `db_tools_image_tag` update; never printed). We never auto-approved or triggered any gated apply.
  - **Live product HTTP upload → ClamAV → S3 end-to-end proof on prod (`LIVE_PRODUCT_UPLOAD_E2E_PASS=true`):** ran a one-off `api` task (`hrms-prod-api:26`, `api` + `pgbouncer` SGs for VPC) executing a CJS script from a short-lived presigned S3 URL (avoids ECS 8192-byte `Container Overrides` limit; temp script deleted afterwards) with a signed `hrms_session` cookie minted in-memory via `SESSION_SECRET` (never printed or exported) on a synthetic `it_clamav_probe_` tenant created via `provision_tenant` with a non-identity document type `HRMS_PROBE_DOC` (no Aadhaar/PAN/consent touched), calling the real public edge `https://d2fra7jilxrhj8.cloudfront.net`:
    - Unauthenticated `GET` documents → **HTTP 401**.
    - Clean valid `%PDF` multipart upload (`POST /v1/employees/:id/documents`) → **HTTP 201**, DB row verified `status=UPLOADED`, `verification_status=NOT_VERIFIED`, `virus_scan_status=CLEAN`, `virus_scan_engine=clamd`, `s3_key` set.
    - 68-byte EICAR wrapped inside a valid `%PDF` uncompressed stream (passes `%PDF` magic `sniffContentType` so ClamAV actually receives it) → **HTTP 400** `{"statusCode":400,"message":"the file failed its virus scan and was not stored"}` — and `DOC_ROWS_AFTER_EICAR=1`, `PENDING_UPLOAD_ROWS=0` (refused before any DB row or S3 object is written).
    - Complete cleanup: `purge_tenant` on test tenant → `POST_PURGE_TENANT_COUNT=1`, `POST_PURGE_EMPLOYEE_COUNT=6`, `TENANT_COUNT_RESTORED=true` (owner's real company and 6 employees untouched). Clean-test S3 object deleted via root `delete-object` (API task role intentionally has no `s3:DeleteObject`) → `TEST_S3_OBJECTS_DELETED=1 REQUESTED=1`, `S3_TEST_PREFIX_REMAINING_OBJECTS=0`, temporary `_ops-tmp/` probe script deleted from S3.
  - **Two harmless provider metadata-only plan items left unapplied intentionally:** `aws_db_parameter_group.main` `log_checkpoints` has identical value `"1"` on both sides (only `apply_method` label `pending-reboot` vs `immediate` metadata — targeted apply left RDS `available` and `paramGroupApplyStatus=in-sync` with zero value change, provider still reports cosmetic diff) and `aws_sesv2_configuration_set.transactional` computed `max_delivery_seconds` default `0` vs unset. Left unapplied/unforced so no DB parameter write happens while owner uses prod.
  - **Dashboard `Pending approvals` KPI bug fixed:** backend `payroll.service.ts` treats both `COMPUTED` and `PENDING_APPROVAL` as awaiting approval (`if (run.status !== 'COMPUTED' && run.status !== 'PENDING_APPROVAL')`) and dashboard `Needs attention` lists both, but KPI card counted only `PENDING_APPROVAL` (showing `0 - Nothing waiting` next to a waiting computed run — also noted in `UI-UX-FINDINGS` DB-2). `dashboard-client.tsx` now counts `COMPUTED` + `PENDING_APPROVAL`; new Playwright spec `apps/web/e2e/dashboard-pending-approvals.spec.ts` (3 cases: only COMPUTED → 1, COMPUTED+PENDING_APPROVAL+LOCKED → 2, only LOCKED → 0) passed locally (`PLAYWRIGHT_DASH2_EXIT=0`) with `typecheck:web` and `typecheck:e2e` exit 0. Deployed as a **zero-downtime `web`-only image roll** (`api`/`worker`/`db_tools` untouched) on `00a2e0b`: `web` running `1/1` `HEALTHY` on `hrms-prod-web:v1-20261225-00a2e0b` (`minimumHealthyPercent=100`, `maximumPercent=200` verified before apply, `WEB_ECS_WAIT_EXIT=0`), `api` still `1/1` `HEALTHY` on `v1-20261224-6d17851` (never restarted), `TFVARS_PROD_B64` synced, and post-roll `deployed-check.mjs` **`40/40 checks passed` (`POST_WEB_ROLL_DEPLOYED_CHECK_EXIT=0`)**. Current live image tags: `image_tag = v1-20261224-6d17851`, `web_image_tag = v1-20261225-00a2e0b`, `db_tools_image_tag = db-tools-20261225-65eeb0e`. CI on `dfdabf7` (containing `00a2e0b` and its new Playwright spec) finished **`conclusion=success` 16/16 jobs** including `Browser journeys (Playwright)`.
  - **Live product invite + join-start + missing-report downloads E2E on prod (`LIVE_INVITE_REPORT_E2E_PASS=true`, container exit 0):** synthetic `it_invite_rep_probe_` tenant via `provision_tenant`, admin `hrms_session` cookie (`['hr.view','hr.write']`, unrestricted scope) minted in-memory via `SESSION_SECRET`, real edge HTTPS calls, then `purge_tenant` with `POST_PURGE_TENANTS_MATCH=true` (`tenants` back to `1`, owner's company untouched) and temp S3 script deleted:
    - `POST /v1/employees/:id/invites` `sendEmail:false` → **HTTP 201**, `HAS_CODE=true` (`CODE_LEN=29`), no `emailDelivery` field.
    - `sendEmail:true` while provider is OFF → **HTTP 201**, `emailDelivery.status = FAILED` (`EMAIL_STATUS_HONEST_NOT_SENT=true`, never fake `SENT`) AND `CODE_STILL_RETURNED=true`.
    - Employee with `email = NULL` → **HTTP 400** (`REFUSED_4XX=true`).
    - `GET /v1/employees/:id/invites` → **HTTP 200**, `CLEAR_CODE_NEVER_IN_LIST=true` (response text contains neither issued code).
    - `POST /v1/auth/join` bogus code → **HTTP 400**; real code → **HTTP 201**, `authorizationUrl` on real `*.amazoncognito.com` `/oauth2/authorize` and HttpOnly `hrms_oauth_state` cookie set (`JOIN_REAL_CODE_HTTP=201 AUTH_URL_ON_COGNITO_HOST=true OAUTH2_AUTHORIZE_PATH=true OAUTH_STATE_COOKIE_HTTPONLY=true`).
    - Self sign-up product flag: `tenants.feature_flags.employee_self_signup` defaults **`true`** (`invites.service.ts` `selfSignUpEnabled` returns `true` when unset — only explicit off/false/disabled/no disables it).
    - `GET /v1/documents/missing` → **HTTP 200**, `missing.xlsx` → **HTTP 200** `MAGIC_PK=true` (4,019 bytes), `missing.pdf` → **HTTP 200** `MAGIC_PDF=true` (32,979 bytes).
  - **Live prod RLS suite (274 checks / 0 failures) AND employee self-principal HTTP isolation (`LIVE_RLS_AND_SELF_ALL_PASS=true`):**
    - `verify-rls.mjs` ran inside a `db-tools` VPC task (`2211c66e65154632b59c8cc1a763cef3`, task `STOPPED` exit **0**): **`274 checks, 0 failure(s)`**, `RLS verification PASSED.`, `app role logs in as hrms_app (super=false, bypassrls=false)`. Two `__verify_tenant_` tenants were provisioned and exercised strictly inside one transaction that was `ROLLBACK`ed (`leftover === 0` check passed), so persistent prod rows were never altered.
    - Self-principal isolation ran on a throwaway `it_self_iso_` tenant via real public HTTPS (`api` one-off task `1554467f3c4040d590c876fb361d7a2c`, `STOPPED` exit **0**, `SELF_ISOLATION_PASS=true`), with two employee users whose DB rows matched `InvitesService.redeem` exactly (`users` + `memberships` with `employee_id` and `roles = '{}'`) and `app_sessions` rows with `roles = []`: admin upload of clean PDF to E1 → `201`; `GET /v1/self/profile` A sees E1 only (`HAS_E1=true NO_E2=true`) and B sees E2 only (`HAS_E2=true NO_E1=true`); `GET /v1/self/documents` A sees own doc (`SEES_OWN_DOC=true`) and B does not (`EXCLUDES_A_DOC=true`); self session calling admin `GET /v1/employees` → **403**; self session A trying `POST /v1/employees/<E2>/documents` → **403**. Cleanup verified: `purge_tenant` → `POST_TENANTS=1`, `POST_EMPLOYEES=6` (`RESTORED=true` — owner's real company untouched), S3 test object deleted via root CLI and `_ops-tmp/` remaining = 0.
  - **Live synthetic payroll E2E on production (`LIVE_PAYROLL_PROD_E2E_PASS=true`):** ran exact Section 3 script from lead-verified contract (Lane K built and proved locally on `0091` JWT mode first) inside a one-off `api` task (`eb4744ee18c641c4b8f878a35bc7cea6`, `STOPPED` exit **0**) against `BASE_URL=https://d2fra7jilxrhj8.cloudfront.net` on `it_payroll_probe_78391d33` (3 synthetic employees, 2026-10-01..2026-10-31 calendar period, paise integer strings; `memberships.roles='{}'` so **0** notification outbox rows queued; `?sync=true` so no worker jobs; never called `/release`): `POST /v1/payroll/runs?sync=true` → **201 `COMPUTED`** `net=6000000` paise, `blockers=0`; `period_key` row auto-created `{"period_key":"2026-10-01/2026-10-31","year":2026,"month":10}` (`0091` contract live); early lock → **400**; self-approve by creator → **400** `Maker-checker: the approver must be a different user from the creator.`; unacknowledged warnings approve → **400**; second-user approve → **201 `APPROVED`**; second-user lock → **201 `LOCKED`**. All Run files endpoints returned **200** with verified `PK`/`%PDF` magic and matching `x-hrms-sha256` + `x-hrms-run-locked: true` (`register.xlsx` 4,118B, `register.pdf` 37,728B, `register.csv` 554B, per-day rate/day XLSX 4,170B/6,100B, protected payslip ZIP `PK` 145,269B, payslip PDF `%PDF` 48,289B, `esi.xlsx` 2,960B, `ecr` 200 JSON `{filename,contentType,content,verification}`). Cleanup: `S3 keys in DB = []`, `PURGE VERIFIED CLEAN: 0 rows in any tenant_id table and 0 in tenants` for test tenant, `_ops-tmp/` S3 remaining = 0 (`PAYROLL_E2E_RESULT=PASS elapsed_ms=5649`). Script header `BASE_URL` is on the whole-app base and `api` task role has no S3 write calls in flow. Post-check `deployed-check` run after payroll E2E: **`40/40 checks passed` (`FINAL_PAYROLL_ERA_DEPLOYED_CHECK_EXIT=0`)**, tree clean on `5316a04`.
  - **Live web Chromium E2E on production caught a REAL bulk-invites bug (`split(/[\\n,]+/)`):** running 6 Playwright browser journeys against live `https://d2fra7jilxrhj8.cloudfront.net` on synthetic `it_web_e2e_` tenants (server-minted `hrms_session` cookies via `app_sessions` + `SESSION_SECRET`, real UI clicks and `download` events, `finally` full `purge_tenant` + S3 object cleanup verified `tenantsTotal=1, employeesTotal=6` restored): J1 (unauth `/login`, `Redeem my invite code` button → real Cognito Hosted UI `/login` with `Sign up`, unauth `/employees` redirected to `/login` no codes, 404 HTTP 404), J4 (documents UI clean PDF upload → UI status `Uploaded. The document is on file and NOT verified.`, EICAR PDF via UI → UI status `the file failed its virus scan and was not stored`), J5 (missing report CSV 670B/XLSX `PK` 4,131B/PDF `%PDF` 37,396B downloads + payroll `Run files` UI downloads `salary-register-2026-10.xlsx` 4,128B `PK`, `.pdf` `%PDF`, payslips ZIP 143KB `PK` + `Last downloaded:` text), J6 (`/self` UI shows own employee only, self session on `/employees` leaks 0 rows, cross-tenant direct URL leaks nothing, 5 smoke pages `/leave` `/payroll` `/setup/employee-code` `/reports` `/setup` all 200 no error boundary) all PASSED on live web.
    - **Real bug caught on live UI J2:** pasting `'WEB-E4\nWEB-E3\nNO-SUCH-CODE-999'` into `Employee codes for invites` produced **`Issued: 0 · Not issued: 1`** with the whole multi-line string treated as ONE bogus code — root cause `employees/page.tsx` `.split(/[\\n,]+/)` in a regex literal (`[\\n,]` = backslash, letter **`n`**, or comma — splits on letter `n` and **not** newline, despite textarea placeholder promising "One employee code per line, or comma separated"!). Existing Playwright test only pasted comma-separated codes so CI missed it. Pre-fix new regression test `apps/web/e2e/employee-bulk-invite-newline.spec.ts` failed locally (`PRE_FIX_PW_EXIT=1`, `invn347523` chopped into `i`, `v`, `347523` fragments) proving both defects. Fixed to `.split(/[\r\n,]+/)` (CRLF/LF/comma, trimmed, deduped). Fix verified by re-running new spec + existing `employee-onboarding-tools-ui.spec.ts` locally (`POST_FIX_PW_EXIT=0`, 3 passed, `typecheck:web`/`typecheck:e2e` 0). Committed on **`0ab3b9a`** — GitHub CI run `51770563264` **`conclusion=success` (16/16 jobs)** including `Browser journeys (Playwright)` with the new spec. Rolled `web` **zero-downtime only** (`web_image_tag = v1-20261225-0ab3b9a`, task def `:26`; `api` still `v1-20261224-6d17851` untouched, `TFVARS_PROD_B64` synced). Clean `deployed-check` right after roll = **`40/40 checks passed` (`DC_EXIT=0`)**. Re-ran full **6-journey live web Chromium suite against live prod on `v1-20261225-0ab3b9a` → `6 passed (40.4s)` (`PLAYWRIGHT_EXIT=0`, `FINAL_LIVE_WEB_EXIT=0`)**: J1 (login + invite button → real Cognito Hosted UI `/login` with `Sign up`; unauth `/employees` → `/login` no leak; 404 HTTP 404), J2 (mail checkbox default OFF; newline codes `WEB-E4\nWEB-E3\nNO-SUCH-CODE-999` → **`Issued: 1 · Not issued: 2`**; real browser CSV download `employee-login-invites.csv` header `Employee code,Invite code,Expires at` + 1 row = 2 lines), J3 (Excel wizard commit **`Created 2`** + both Next steps links visible + click `Upload employee documents` → `/documents/bulk-upload` Aadhaar-pause note), J4 (clean PDF UI upload `Uploaded. The document is on file and NOT verified.` + EICAR UI upload `the file failed its virus scan and was not stored`), J5 (6 real browser downloads verified bytes: `missing-documents.csv` 670B / `.xlsx` `PK` 4,131B / `.pdf` `%PDF` 37,396B + `salary-register-2026-10.xlsx` `PK` 4,129B / `.pdf` `%PDF` 38,199B / payslips ZIP `PK` 143,234B + `Last downloaded:` text), J6 (`/self` UI shows own employee; self on `/employees` leaks 0 rows; cross-tenant direct URL leaks nothing; 5 smoke pages 200 no error boundary; **0 `pageerror` exceptions in all 6 tests**). Cleanup after 6/6: `purgedCount=2`, `remainingTestTenants=0`, `probeTenantsRemaining=0`, `tenantsTotal=1`, `employeesTotal=6` (owner data untouched), S3 `deletedCount=3` (2 uploaded test PDFs + 1 temp script) and `_ops-tmp/` remaining `0`, local `handoff.json` deleted. Screenshots from synthetic live runs saved locally in `D:\code\cache\temp\opencode\live-web-screenshots\` (outside repo, synthetic data only).
- **Fresh push-triggered CI 16/16 GREEN (proven):** CI run `51625848488` on commit **`6f1e95f`** finished `conclusion=success` (`WATCH_EXIT=0`): ALL 16 jobs `success`, including `Deploy (OIDC) - build & push all images (api)` and `(web)` via OIDC on a push event, `Browser journeys (Playwright)`, `Verify (typecheck + tests)`, `Tenancy + secret gates`, `DB verify`, `Terraform fmt + validate` and container builds. (`oidc.tf` changes for this are committed in `6f1e95f` and live in AWS.)
- **GitHub Actions `Deploy (OIDC)` fixed and proven green:** CI run `51610030576` (commit `0d60afa`) ended **`RUN_CONCLUSION=success`** with **`Deploy (OIDC) (api): success`** and **`Deploy (OIDC) (web): success`** alongside all 13 non-Deploy gates. Fixes required (all proven from live logs / CloudTrail / TLS handshake):
  1. `prod.tfvars` needed `github_org`/`github_repo` (roles had `count=0`) and removed broken `data.aws_iam_openid_connect_provider.github` first-create refresh bug in `oidc.tf`; OIDC provider + `hrms-prod-github-deploy` role + ECR policy created by targeted Terraform apply.
  2. GitHub repo variables `AWS_DEPLOY_ROLE_ARN` and `ECR_REPOSITORY_PREFIX=hrms-prod` set via `gh variable set` (repo secrets/variables were empty).
  3. Provider `client_id_list` and role `aud` condition changed from typo `sts:AmazonWebServices.com` to real `sts.amazonaws.com` (matching `configure-aws-credentials` default audience).
  4. `thumbprint_list` updated to 5 measured thumbprints (live TLS chain now Let's Encrypt `YR1` / `Root YR` / `ISRG Root X1` + 2 legacy thumbprints) — measured via TLS handshake SHA-1.
  5. Role `sub` `StringLike` list includes immutable numeric-ID subject prefix `repo:shauryaojaswa@77228040/hrms-pilot@1503033307:*` alongside legacy `repo:shauryaojaswa/hrms-pilot:*` — GitHub's OIDC `sub` claim for this repo is `repo:shauryaojaswa@77228040/hrms-pilot@1503033307:...` (proven from CloudTrail `userIdentity.userName`).
  6. `ci.yml` `deploy` matrix changed from `[api, worker, web]` to **`[api, web]`** (worker shares the `api` image in `ecs.tf`; no `hrms-prod-worker` ECR repo exists) with `role-to-assume` `secrets || vars` fallback and JWT prod web build args (`NEXT_PUBLIC_API_BASE_URL=https://d2fra7jilxrhj8.cloudfront.net`, `NEXT_PUBLIC_AUTH_MODE=jwt`).
- **`deploy-infra.yml` (`Deploy infrastructure` workflow):** separate from `CI`; fails historically since 21 Dec because `TFSTATE_*`/`TFVARS_PROD_B64` vars/secrets and reviewer-gated `production` environment are unconfigured (and `plan` job lacks `environment:` while `github_deploy_infra` trust requires it). Left intentionally untouched — reviewer gate on infra changes must NOT be weakened for a green check.
- **Earlier deployment record (`d224215`, superseded by `69e3704` above):**
  - Previous tag `v1-20261224-d224215` (`db-tools-20261224-d224215`) had migrations `0070`–`0090` (86 migrations) applied and 39/40 checks.
- **Object store in prod:** `S3_BUCKET=hrms-prod-documents-932432120879` and `S3_KMS_KEY_ID` are set on the API task definition; task role `hrms-prod-api-task` grants S3 `PutObject`/`GetObject` on `documents/*`, `letters/*`, `payslips/*` (branding logos under `payslips/<tenant>/branding/`) plus KMS, and store sends `aws:kms` SSE. Virus-scan default remains refusing until ClamAV daemon is deployed (`NOT_SCANNED` recorded unless `VIRUS_SCAN_REQUIRED=true`).
- **Agent Toolkit for AWS:** set up for profile `default` (advanced experience, region `ap-south-1`): 26 skills installed, `aws-mcp` configured in 4 MCP config files with `AWS_MCP_PROXY_PROFILES=default` (OpenCode `mcp.servers` uses `environment`), catalog verified (`138` skills, exit 0), advanced rules in global `~/.config/opencode/AGENTS.md` (project instructions take precedence).

## Latest state (24 Dec 2026, additions on top of the 23 Dec table)

All commits below are on `origin/main`. Subagents ran on `opencode-go/subq-savant-1.4-free` only,
with strict file ownership; the lead re-ran their typechecks and tests before every commit.

| Commit(s) | What landed |
|---|---|
| `6695cec`, `4ab95e7` | Missing-document report XLSX/PDF; `/setup/employee-fields` admin screen for field definitions. |
| `8e36725` | Straddling-period statutory export refusal: ECR, ESI, PT and LWF refuse a period crossing two wage months with a message naming both months (2 integration tests). |
| `ef0f1ce` / `c33e455` | **O11 reports API and web hub.** Four report kinds (employee master, headcount, joiners-leavers, leave balances) + saved views (`/v1/reports`, 12 integration tests) and `/reports` UI screens (`reports.spec.ts` green in CI). |
| `c784c22` / `aa85775` / `f1e8011` | **O6 open document types.** Migration `0084` `document_types` (AADHAAR/PAN-only CHECK on `verifiable`), `applies_to` honoured in checklist and missing report, `/setup/documents` UI; virus-scan seam `virus-scan.ts` (`RefusingVirusScanner` default `scanned:false` / `NOT_SCANNED`, `ClamdTcpScanner` `zINSTREAM` over `node:net`, migration `0085` `virus_scan_status`, 4 TCP protocol unit tests). |
| `87863e8` / `ac41629` | Bulk document upload `POST /v1/documents/bulk-upload` (zip + multi-file `<code>__<type>.<ext>`, 7 API tests) and `/documents/bulk-upload` UI. Note: with `S3_BUCKET` unset and the refusing scanner default, uploads are honestly refused, never faked. |
| `2f9c6d2` / `1e70465` / `67d243c` | **O5 salary component catalogue.** Migration `0086` `salary_components` (effective-dated versions closed via `valid_to`, DAG check via `orderComponents`, 19-component owner starter set), `/v1/salary-components` (13 unit + 9 integration tests), `/setup/salary-components` UI (Playwright spec green locally). |
| `8a1b04f` / `574916d` | `/employees/import-v2` import wizard UI (`employee-import-v2.spec.ts` green); `ensure-web.mjs` dead build-lock PID handling. |
| `3354d46` | Sidebar link renamed `Component catalogue` and `helper.ts` Salary link made `exact: true`: `'Salary components'` had made non-exact `{ name: 'Salary' }` match 2 links, breaking 14 journeys in CI. CI on `3354d46` went fully green on all non-Deploy gates. |
| `b971c68` | Attendance register export `GET /v1/attendance/register?period=YYYY-MM[&locationId=][&format=json\|xlsx\|csv]` with day marks and coverage (`markedDays`, `expectedDays` join/exit-bounded, `unmarkedDays` — never defaulted to present). 3 integration tests. |
| `545eeb8` | Attendance-lock approval gate as opt-in company policy `requireLockedAttendance` (`PUT /v1/payroll/policy`). Default off (proven unchanged); on -> approve returns 400 naming `POST /v1/attendance/lock` and unlocked day count until every in-service day is locked (2 integration tests). |
| `880734e` | Owner decision 7 loud warning: assembler puts `employmentType` on `EmployeeSnapshot` ONLY for `APPRENTICE_NAPS`/`APPRENTICE_NATS` (non-apprentice input hashes unchanged), engine emits `APPRENTICE_STATUTORY_OFF` WARNING (acknowledgeable at approval). 151 engine+runner tests + new tests green. |
| `673fbc9` / `fde90bc` | **O8 summary attendance shape.** Parser (`Worked Days`, `Weekend`, `Holidays`, `Paid Off`, `Leaves`, `LEAVE ADJUSTMENT FROM BALANCE`, `Payable Days`, `P_Days`, `M_Days`, `LOP`): stated `payableDays` and `computedPayableDays` both returned, `PAYABLE_DAYS_MISMATCH` error sets `usableAsInput: false`, never overwrites, `COUNT_NOT_NUMERIC` never coerced to 0 (19 unit tests). Wired to read-only `POST /v1/attendance/summary-preview` reconciling stated counts against stored `attendance_days` (never writes days or creates employees; 2 integration tests). |
| `082c662` | **O5 per-employee salary import API.** `/v1/salary-imports?validFrom=YYYY-MM-DD` + `/:id` + `/:id/commit` (`source='SALARY_REGISTER'` in `employee_import_batches`). Exact BigInt paise, blank cells omitted, code match only, `createSalaryVersion` per CREATE/UPDATE row. Re-import gives all `UNCHANGED` and 0 new versions (10 integration tests). |
| `ec0b1d2` | Payslip ZIP archive `GET /v1/payroll/payslips/archive?runId=` (`payroll.export`): each PDF inside still protected by its own employee password, `-DRAFT` on unlocked runs/entries, `renderStoredZip` deterministic zip helper in `@hrms/tabular-export` (fixed timestamps, STORE, zip-slip-safe names). Note: encrypted PDF bytes are NOT compared across renders because AES-CBC uses a fresh IV per stream by design — decrypted text and entry names repeat identically. 31 tests pass. |
| `1ee26d0` | **`Fixed Inhand` check only (O5).** Empirically on the five owner workbooks (aggregate counts only) `Fixed Inhand` tracks full-month net pay (`Net Salary × M_Days/P_Days`), and sits LEFT of the `Fixed_Gross` group. `checkFixedInhand` runs engine net at LOP=0 for mapped fixed components and employee statutory flags, reporting stated/computed/exact difference and MATCH (±₹1) / DIFFERS / UNVERIFIED. Never added to `monthly`, never blocks CREATE, re-import stays `UNCHANGED` (2 unit + 1 integration tests). Also recognises `Update Emp code`. |
| `b387c1e` | One-time entries Excel upload `POST /v1/payroll/one-time-entries/import` (preview default; `?commit=true` requires `payroll.run`). Wide one-time columns (`Incentive`, `Travel Reim`, `Advance`, `Other deduction`) or long sheet. Stateless server re-parse on commit, content-idempotent (`ALREADY_EXISTS`, re-import creates 0), `DUPLICATE_IN_FILE` protection consistent before/after import, uploaded incentive proven in computed run `lines` with character in `trace` (9 tests with existing one-time suite). |
| `b96166e` | Semgrep parser fix (no inline `import('...')` type syntax) and `payslip.spec.ts` `exact: true` locator + button renamed `Download all salary slips (ZIP)`. `Tenancy + secret gates` green on CI `b96166e`; `payslip.spec.ts` + `run-exports.spec.ts` 2/2 pass locally. |
| `f07d0b4` | `/reports/attendance` report screen + hub link + `pages`/`ui-axe` route lists; 3 unit tests for one-time parser. |

**Verified locally on this state:** `npx tsc -b` exit 0, `typecheck:web` exit 0, `typecheck:e2e` exit 0.
Playwright passed locally for all new UI specs (`employee-import-v2`, `reports`, `field-definitions`,
`document-types-setup`, `bulk-documents-upload`, `salary-components`, `run-exports`, `payslip`, `employee-fields`,
and `pages` + `ui-axe` + `ui-overflow` on the earlier new routes). Latest CI runs after `b96166e` were still
finishing at time of writing — check `gh run list` for `f07d0b4` before claiming CI green; `Deploy (OIDC)` still
fails on expired AWS credentials (expected until owner runs `aws login`).

**O9 real-workbook reconciliation RUN (24 Dec):** `node --import tsx tests/real-data/reconcile-conventions.mts` reads the owner's 7 real payroll workbooks from `REAL_DATA_DIR` (201 rows, 201/201 computed, 0 refused) through the real TS `computeEmployeePayroll` in two passes (`overlay` vs `statutory` house policy). Overlay pass has **`UNEXPLAINED` = 0** differences (302 metric differences: 4 DATA on the 2 `P_Days > M_Days` rows and 298 RULE differences — PF statutory base vs client 12% of Basic+Other, ESIC statutory `RUPEE_CEIL` vs sheet `ROUND` plus 3 sheet ESIC variances); net accounting identity holds on **201/201** rows; overlay OFF has `UNEXPLAINED` = 0 with 88 additional earned differences named `RULE` that vanish when overlay turns on. Real anomaly counts measured match brief O9 exactly: 4 codeless rows, 2 `P_Days > M_Days`, 3 ESIC deviations, 10 UH Delhi wide summary count disagreements (out of 474 statements, 79 rows). Money hygiene counted explicitly: 1 sub-paisa fractional formula cell rounded half-up to paisa and 2 text `LWF` cells in `05-PR JH.xlsx` disclosed (never silently hidden). Full details in `docs/O9-CONVENTION-RECONCILIATION.md`; comparator unit tests in `packages/payroll-engine/test/convention-reconcile.test.ts` (including a tampered-net test proving unexplained bugs are never labelled RULE).

**No subagent lanes are running now.** All delegated lanes through `008edd1` were independently re-run by the lead and pushed. Leave opening balances maker-checker (`0090`, 81 tenant tables) and monthly credit rule, and the stored-period picker in the New run wizard (`e056bfa`), have all landed.
**ADR-022 CONTRACT completed in migration `0091` (`0091_payroll_period_key_contract.sql`, 24 Dec 2026):** backfills any remaining null `period_key` with 0087's exact `start/end` formula, refuses if any null key or invalid/missing `payroll_periods_tenant_period_key_uq` remains, drops `payroll_periods_tenant_id_year_month_key`, and validates `payroll_periods_cycle_fk`. `resolvePeriod` (API), worker run period resolution, cycle period generation and compliance month lookup no longer key on `(year, month)`; legacy null-key rows are adopted only on exact date match. Two cycle windows starting in the same calendar month now both store (`payroll-cycles`, `payroll-period-immutability` integration tests updated and passing; `db:verify` 274 checks / 81 tables; `db:lint` 0 new findings with +1 baseline entry for the deliberate constraint drop). **Next free migration number: `0092`** (verify `ls db/migrations` first — production has not yet received `0091`).

**Latest verified landings after the table above (24 Dec, commits on `origin/main`):**
- `65904f1` O7 Model A `payroll_cycles` + `period_key` + `periodCredit` (migrations `0087`/`0088`); `da16e86` `/setup/payroll-cycle` UI; ADR-022 in `36d9c2b`.
- `493ca6d` O8 leave upload (`/v1/leave/upload` — code/name+DOJ/fuzzy confirm, LWP overdraw in hundredths, no attendance overwrite, idempotent per date; 54/54 tests re-run by lead).
- `ceccddd` + `01057bd` gate O-A/O-B spec `multi-company-gate.spec.ts` (3 journeys verified locally and in CI).
- `bbbff2a` run-page payable-days derivation (basis `divisor − LOP` beside real calendar days; `payable-days-derivation.spec.ts` green).
- `fff7910` O4 saved per-company header mappings by fingerprint (`0089_employee_import_mappings`; `GET/POST /v1/employee-imports/mappings`; `db:verify` 272 checks / 79 tables). **Next free migration: `0090` until leave lane takes it.**
- `c97d7d9` O5 salary import wizard UI `/employees/import-salary` (`salary-import-ui.spec.ts` green locally; commit counts read from `response.committed.*`).
- `f774c2c` O9 ESI auto-applicability from basis at `createSalaryVersion` + pre-flight ESI crossing findings + PT/LWF manual override with mandatory reason + incentive gross-up rate option (`incentiveGrossUpRate` 0..1, default off, `INCENTIVE_GROSS_UP` line + warning). Engine + overlay + policy 179/179 re-run by lead.
- `faa1215` Company logo on salary register PDF (`TabularModel.logo`, `BrandingService.logoBytes` fetched outside run `withTenant`, PNG/JPEG only, text-only fallback if store unconfigured; byte-identical on repeat; 24 tests green).
- **Rate limit fix `d7d5ef6` (CI green 13/13 non-Deploy on this commit — full Playwright + gate journeys + migrations through 0088/0089 in CI):** pre-identity `rateLimitMiddleware` had put every `/auth` path (including authenticated `GET /v1/auth/tenants`) on the anonymous **60/min per-IP** sign-in pool. 200 office users behind one NAT (or 72 CI specs from `127.0.0.1`) exhausted it together -> 429s. `checkAnonymous` now limits only `PRE_IDENTITY_AUTH_PATHS` (`config`, `callback`, `join`, `self-signup`, `logout`) per IP; `tenants`/`me`/`switch-tenant` use `checkVerified` per tenant+user in `AuthController` after `currentIdentity` (`feature_flags.rate_limits.auth` override works per user). Tests prove both sides (16/16 pass). Do not weaken this or raise global IP limits in production.
- `d0bd57b` Playwright trap to remember: Next's `<div id="__next-route-announcer__" role="alert">` also has `role="alert"` — ALWAYS assert alerts with `getByRole('alert').filter({ hasText: ... })`, never bare `getByRole('alert')`. And `Button` with `disabledReason` wraps in a `<span>`; `disabled` prop disables button. And salary-import `commit` returns real commit counts under `response.committed` (top-level `create`/`update` are preview counts).

**Next free migration number:** `0092` (verify `ls db/migrations` first).
**Real register through product import API (24 Dec):** `docs/O-C-REGISTER-PRODUCT-IMPORT.md` — `Eligibility Registers.xlsx` (311 rows, 7 sheets) previewed and committed on a temporary `it_realreg_` tenant via real HTTP API: **287 CREATE -> 287 created, 0 failed**, retry `alreadyCommitted: true`, XLSX exports valid, tenant purged. Aggregate-only record includes exact machine reason counts for 12 `NEEDS_DECISION` (4 duplicate code in file, 6 duplicate UAN, 2 duplicate PF) and 12 `REJECT` (4 bank format, 3 `CODE_MISSING_APPRENTICE` covering all 3 NAPS/NATS rows, 2 `CODE_MISSING`, 1 `AADHAAR_LENGTH`, 1 `NAME_MISSING`, 1 `PAN_FORMAT`). Gate O-C human steps remain open.
**Gate O-A full-scale synthetic proof (24 Dec, `gate-o-a-scale.spec.ts`, 4/4 passed locally in 2.5m):** one operator provisioned 3 companies with distinct document types and custom field definitions, onboarded **300 / 400 / 500 Excel rows through `/employees/import-v2` UI plus 1 manual `/employees/new` employee per company** (per-company totals **301 / 401 / 501 = 1,203**, 0 failed rows), downloaded the missing-document report as Excel and PDF from `/reports/documents` UI buttons (verified `PK` and `%PDF` bytes), and proved company codes never appear in another company's list or missing-document report. Tenants purged in `afterAll`.

**`NEEDS_DECISION` operator resolution (24 Dec, verified by lead):** `POST /v1/employee-imports/:id/resolve` (`hr.write` + unrestricted scope, optional `Idempotency-Key`, batch `FOR UPDATE`, all-or-nothing validation, `409` once `COMMITTED`, `ONBOARDING_WORKBOOK` only, PII-free `employee_import.resolved` audit) + additive `candidateEmployeeId`/`candidateEmployeeCode` on `NEEDS_DECISION` rows + `Rows needing your decision` UI on `/employees/import-v2`. Linked rows fill only empty target `fatherName`/`mobile`/`email`/`dateOfBirth` (never `employeeCode`, never double-encrypting staged identifiers). Lead re-ran: 25/25 import integration tests, `tsc -b` 0, `typecheck:web`/`e2e` 0, semgrep 0 ERROR findings, and Playwright `employee-import-resolve-ui` + `employee-import-v2` + `pages` + `ui-axe` **5/5 passed (3.3m)**.

**Employee-code policy (24 Dec late, verified):** `GET/PUT /v1/employee-code-policy` + `/setup/employee-code` UI built with ONE Kimi K3.2 Flash lane (backend) + free `beam-contributor` lane (UI); lead independently re-ran 43/43 tests, all typechecks, exact semgrep 0 ERROR, `db:verify` 274/81, and 9/9 Playwright. Codeless re-upload matching existing PAN/UAN/near-match routes to `NEEDS_DECISION` (no duplicate, no sequence consumed on preview).
**Owner decisions (24 Dec late):** **Pause Aadhaar scan linkage on import — do NOT link; provide an upload-only option for employee documents.** Proceed with **employee login accounts + email delivery** so owner can create a company, supply its employee list, and onboard/invite incrementally ("add on as we go").

**SMTP email transport + bulk invites + upload options (24 Dec late, verified by lead before operator-bootstrap edits):**
- Real `SmtpNotificationTransport` (`nodemailer`) wired into `buildNotificationTransport` for `NOTIFICATION_PROVIDER=smtp` and `'ses'` (API and worker share factory, default `''`/`log` still refusing logging transport; unknown `gupshup`/`msg91` still `UnavailableNotificationTransport`). Config errors → `NotificationConfigurationError` inside `send()` (never throws at boot); delivery failures → `NotificationDeliveryError` with safe code only; real server `messageId` only. Invite `POST /v1/employees/:id/invites` optional `sendEmail: true` sends after commit, returns `emailDelivery.status: 'SENT'|'FAILED'` with code preserved, codes NEVER in audit/log/message. Terraform `email.tf` + `ecs.tf` + `iam.tf` SMTP env/secret-ARN/IAM conditional wiring (`fmt`/`validate` exit 0; defaults empty so prod unchanged until configured).
- UI: bulk `Employee login invites` card on `/employees` (up to 200 codes/batch, per-code errors for missing email, one-time CSV download formula-safe, never browser storage, incremental batches) and upload-only links from import result and `/employees` to `/documents/bulk-upload` + per-employee Documents tabs, with explicit notes that uploads are never auto-linked to Aadhaar numbers and never auto-verified (Aadhaar linkage PAUSED per owner).
- Lead re-ran: 84/84 SMTP/invite/notification tests (10 files, including real local TCP SMTP wire test) and earlier 12/12 Chromium Playwright (upload options, bulk invites CSV/storage check, import resolve, `employees`, `bulk-documents-upload`, code policy, `pages`, `ui-axe`, `ui-overflow`), `db:verify` 274/81, exact `lint:tenancy` 0 ERROR (`SUMMARY_EXIT_CODES tsc=0 tcw=0 tce=0 pw=0 dbv=0 sem=0`). Operator runbook written: `docs/EMPLOYEE-LOGIN-AND-EMAIL-RUNBOOK.md` (includes live SES facts: **sandbox `ProductionAccessEnabled=false`, 200/day, 0 verified identities** in `ap-south-1`).

**Zero-company operator bootstrap fix (verified):** prod `platform_operators` had **0 rows** and Cognito pool **1 user** (measured live). Found and fixed deadlock: operator with 0 companies got 401 at callback (`chooseTenant` null) so could never reach `/companies` by cookie session. Fixed via HMAC-signed HttpOnly `hrms_operator` cookie (`SESSION_SECRET`, `timingSafeEqual`, 8h) accepted ONLY by `/v1/auth/tenants`, `/v1/auth/me` and `platform.controller` `requireOperator` (+ Origin check on create; `switch-tenant` exchanges it for a real `app_sessions` session cookie and clears it). TenantGuard never accepts it (proven 401 on `/v1/employees`), no migration, no `TenantContext` change, no fake tenant. Lead verified: 7 API unit/integration files **39/39 pass** (incl. real JWT callback HTTP flow and all session/platform/operator JWT regressions), web unit tests **92/92 pass**, `tsc -b`/`web`/`e2e` 0, and **real JWT-mode Chromium browser proof passed** (built JWT bundle on isolated ports 3107/3108: `/companies` loads without bounce, Create company via UI, Switch to mints real session cookie, `/v1/auth/me` and `/v1/employees` 200; tenants purged, dev `.next` restored via `ensure-web.mjs` exit 0).

**Remaining open items after this batch deploys:** configure live SMTP (owner verified SES sender identity / click verification link, SES SMTP credentials in Secrets Manager ARNs in `prod.tfvars`, `notification_provider = "ses"`, targeted ECS roll; SES sandbox blocks non-verified recipients until production access approved); `alarm_email` inbox (owner email needed for 40/40); ClamAV daemon (owner spend approval); Aadhaar counsel view (linkage itself paused by owner); Gate O-C human sign-offs (real register into real company checked by owner, HR uses missing-doc report themselves, parallel payroll sign-off, SME statutory decisions, real portal/bank template checks). CI `Deploy (OIDC)` is now fixed and green (`6f1e95f` 16/16).

---

## Earlier state (23 Dec 2026, the multi-company onboarding programme)

Governing brief: `docs/MASTER-PROMPT-MULTI-COMPANY-ONBOARDING-2026-12-23.md`.
The owner is putting **N client companies** on the product (three was an example, not a
limit); each company is its own tenant, and one HR admin must be able to create a company,
switch between companies and onboard employees from the owner's own Excel files without SQL.

**Owner decisions taken on 23 Dec (the six open questions of the brief, §3):**

| # | Decision |
|---|---|
| 4 | **One tenant per company.** Nothing is hard-coded to three; a fourth, fifth or hundredth company is the same call with a different name. |
| 5 | **The payroll cycle is asked per company at creation** (kind, anchor day, pay day) and recorded on the tenant's `payroll_calendar`; the calendar month is the default, not a silent assumption. |
| 6 | **Match the owner's current payroll now**: the PF/ESIC conventions become a per-company overlay, and every difference from the published statutory pack is shown as a `RULE` difference. SME sign-off is still open. |
| 7 | Apprentices (NAPS/NATS): **every statutory flag off, with a loud warning**, until the SME decides. |
| 8 | An import stores **only the last four digits of an Aadhaar plus a keyed hash and the scan**; full numbers are never written to `employees.aadhaar_ref`. |
| 9 | A new company starts with the **nine standard document types**, Aadhaar / PAN / bank proof / photo mandatory; a company adds its own in the UI. |

**Landed (all on `origin/main`):**

| Commit | What |
|---|---|
| `aaef918` | Four audit defects: the `DEBUG-PAYLOAD` log in the rule-pack propose path, `LEAVE_ENCASHMENT` missing from the API's wage characters, `email` never written on employee create (so nobody could be invited), and the flaky session-cookie test that failed CI. |
| `c9af01d` | **O1 - companies and the operator switcher.** Migrations 0074-0076: `platform_operators` + `operator_tenant_access` reachable only through SECURITY DEFINER doors (no privilege for the app role, RLS forced with no policy), `users.operator_id` writable only by the bind door (a trigger - a column REVOKE cannot express it because the table-level privilege implies the column). `GET /v1/auth/tenants`, `POST /v1/auth/switch-tenant` (a server-side re-bind of the session, audited in both companies, old session destroyed first), `GET`/`POST /v1/platform/tenants` (provision + bind + starter kit + document checklist + payroll cycle). `db/scripts/create-platform-operator.mjs` creates an operator (there is deliberately no endpoint that can). |
| `90b6e15` | The switch proved with a real session cookie in `AUTH_MODE=jwt`: replaying the previous cookie after a switch is a 401. |
| `4187c3b` | Import parsing primitives in `packages/importers`: dates (eight shapes, day-first with an explicit ambiguity status and a per-company order), identifiers read as text (an 11-digit Aadhaar is reported, never padded), whole-workbook reading with cell classification, header normalisation + fingerprint, credential-looking header detection, repeated-header detection, exact rupee-to-paise cells. 189 tests, all synthetic. |
| `d30d384` | The governing brief itself. |
| `e5ba461` | Payroll/leave/validation defects: the worker receives the policy the API resolved; a stored payroll period is never rewritten under an existing run (409 naming both ranges); leave accrual/carry-forward/approval are idempotent and refuse locked days naming the regularisation path; the validation summary reports `attendanceLocked`. |
| `af63caf` | The onboarding workbook parser: sheets classified by header (EMPLOYEE / APPRENTICE / ATTENDANCE / OTHER), header-row repair, credential columns never mapped, duplicate UAN/PF/ESIC warnings that never quote a cell. |
| `cae60f7` | **O2a - per-company field sets.** `employee_field_definitions` (16 system fields per company), custom values validated against the definitions, required-to-save vs required-for-payroll, inactive values preserved and hidden, `?customField=key:value`, apprentice flags derived, PF account encrypted and returned masked. Migrations 0077/0078. |
| `fe9d827` | Draft employees: 0079 makes date of birth, gender and work location nullable; the engine refuses a PT variant it cannot choose (`PT_INPUT_MISSING`) and no longer computes NaN ages; the assembler refuses a run naming an employee with no work location. |
| `03645cb` | **O4 - the onboarding import API.** Preview stages every row with an outcome, commit writes them once (savepoint per row, Idempotency-Key and state), rows/rejected XLSX exports are formula-safe and audited, identifiers encrypted, Aadhaar reduced to last4 + keyed HMAC. Migrations 0080-0082. |
| `123940e` | **O7 (API side) - the company's payroll cycle applied.** `tenants.payroll_calendar` was written and read by nothing; a new period must now match the company's cycle (calendar month or anchor day) and start date. |
| `f356e05` | The untyped `employees.personal` bag retired: no writers, readers moved to the named columns (Form 16 now prints `address`), and a request that still sends it is refused. |
| `d339f46` | 0083: a DRAFT may be saved with no date of joining; the assembler refuses it by name, and preflight/validation/leave report or refuse it instead of comparing against `'null'`/1970. |
| `74b0858` | Import safety on real shapes: attendance workbooks refused by name of the attendance endpoint, duplicate UAN/PF/ESIC and PAN/UAN/near-match are NEEDS_DECISION, and a committed test reads the owner's real register from `REAL_DATA_DIR` (7 sheets, 311 rows, 110 without Aadhaar). |
| `9274378` | The web company switcher, `/companies`, the sign-in company picker, and the 401 body-drain fix the accessibility run found. |
| `fdb987c` / `9c938a5` | One-time entries API (`GET`/`POST`/`DELETE /v1/payroll/one-time-entries`, idempotent, duplicate-refusing, frozen once a run exists); the live missing-document report (`GET /v1/documents/missing` and `.csv`, per-reason counts, masked mobile, formula-safe audited CSV). |
| `4e54ce3` + `9215c7d` | **O3 web - manual form on the company's field set.** Company-defined fields rendered by type/section, "Save as draft" (DRAFT, null DOB/gender/location, never an invented date or gender), duplicate-code dialog opening the existing employee, detail card grouped by section with retired values shown/cleared. Eight Playwright journeys in two specs pass, plus axe/overflow/pages. |
| `bebb5bb` / `7cdb047` | `@hrms/tabular-export` (CSV/XLSX/PDF with formula safety, paise-as-number XLSX, Indian-grouped PDF money, and pinned timestamps so CSV, XLSX and PDF re-renders are byte-identical). Salary register per run (`/v1/payroll/runs/:id/register.{csv,xlsx,pdf}`): DRAFT until locked, final with company, period, run id, hash, finalizer and totals after lock, identical bytes on re-download, audited. **ADR-021**: corrections are supplementary runs only (never VOID a run with obligations); `salary_structures` kept. |
| `9006475` | **O5/O9 engine + policy.** Engine `esiWageComponents` (configured ESI base with trace + `ESI_CONVENTION_BASE` warning) and `roundingReconciliation` (`BALANCE` default / `COMPONENT_SUM`, sum of lines = statement either way). Effective-dated `tenant_settings` key `payroll_policy` via `GET`/`PUT /v1/payroll/policy`, resolved once per run/preview into defaults + stored + request override and carried to the worker payload. |
| `9154a5f` + `3b7bce0` | **O8 per-day salary report.** `/v1/payroll/runs/:id/per-day?view=rate\|day&format=json\|xlsx\|pdf\|csv` from frozen snapshots/lines/statements: rate view per component (monthly, monthly/divisor rate, basis & calendar payable days, LOP, earned), day view summing to statement gross to the exact paisa via an explicit `ROUNDING_RESIDUAL` row. |
| `22ae45e` / `281e5e3` / `95de5c5` | CI fixes: full-month periods and attendance in four API/adversarial fixtures and a genuinely invalid `dateOfBirth` for the failed-create retry test (all of `apps/api/test` is run in CI's DB verify); Dockerfile copies/aliases `tabular-export`; e2e `createEmployee` picks gender explicitly (MH PT needs it); `ui-visual` login uses `snap()` so pixel diffs only run on `.platform` (win32). **CI on `95de5c5` is green on every job except `Deploy (OIDC)`** (expired AWS credentials). |

**CI:** run `51297808905` (`4187c3b`) - 13 gates green, only `Deploy (OIDC)` red
(the OIDC trust / IAM role is still not configured). Later runs were not read
back one by one; `Deploy (OIDC)` remains the only known red gate.

**In flight (not yet committed, do not treat as landed):** O11 reports API
(subagent); O6 open document vocabulary (`document_types` per company,
migration 0084, `applies_to`).

**Next, in order:** O5 (component catalogue, per-employee salary import);
O6 (bulk upload ZIP / `<code>__<type>`, the `/reports/documents` screen with
Excel/PDF download and virus-scan seam); O8 (attendance summary shape and
attendance lock gate, leave upload); O9 (remaining owner conventions); O10
(payslip PDFs archive, generic export on the UI); O11 web screens; O7's web
side and the payroll page's attendance-lock checklist.

**Still open (unchanged unless noted):** alarm subscriber, SMTP vs S3 delivery, recovery
window, SME sign-off on the statutory rules and on the owner's PF/ESIC conventions (now
configured as an overlay by owner decision), bank and portal templates, AWS credentials
(expired - the deploy is blocked until the owner runs `aws login`).

---

## Earlier state (22 Dec 2026, end of the UI programme)

**Landed today (all on `origin/main`):**

| Commit | What |
|---|---|
| `abb407d` | Zombie-run reconciliation: migration 0068 (`reconcile_abandoned_payroll_runs`), worker tick at start + every 60s, 4 tests, `run-db-task.ps1` stderr fix. The 19 Dec orphan (`73dc9ed1`) healed in production at 07:07:16Z with the reason its job carried. |
| `b49d6ad` | Every P0/P1 UI finding of `docs/UI-UX-FINDINGS.md`: dashboard attention across ALL months, FAILED reason end to end + `createdAt`, no fabricated "vs prev", grouped warnings, table overflow, one month control, validation picker, reconciliation honesty, audit actor names + human labels, 404 route list. |
| `289984e` | U0 foundations: tokens, Inter + Noto Sans Devanagari (self-hosted, OFL), lucide icons, 18 kit components, AdminShell + EmployeeShell, role-aware nav from `GET /v1/auth/me`, `docs/design/UI-SYSTEM.md`. |
| `0dc7515` | Self surface: `GET /v1/self/attendance` (bounded 62 days), `/v1/self/leave-balances`, `/v1/self/tds-declarations`, `POST /v1/self/leave-requests` (idempotent, overlap-refusing). The self route-table tripwire now covers EVERY self controller + a behavioural proof that a body cannot name an employee. |
| `4f14335` | Release console: migration 0069 (`held` on a delivery), publish selected/all (order-insensitive `employeeIds`, hashed), hold/unhold with reason + audit, retry refuses held, PUBLISHED only when the release is complete. |
| `1c12743` | The four lanes merged: second kit DELETED, payroll console (month strip, checklist, tabs, trace drawer, release tab), people/admin screens, the employee's own six destinations, branded login, `docs/design/UX-PATTERNS.md` + `COMPETITOR-UX-NOTES.md`. |

**Verification after the merge:** typecheck (monorepo + web) clean; **983 tests /
114 files** green; production web build green; deployed checks **39/40** (the one
failure is the deliberate alarm-subscriber gap, owner decision #1).

**Deployed:** `v1-20261222-e6dce41` (api/web/worker) + `db-tools-20261222-e6dce41`;
migrations through **0069** applied in production (`held`, `held_reason`,
`held_by`, `held_at` on `payroll_release_deliveries` - confirmed by a
db-tools task against the deployed database). Terraform rolled all four task
definitions. The deployed API answers the extended `GET /v1/auth/me` with 200
(`tools/session-probe/run.ps1`: expiry round-trip drift 0, cookie accepted) -
which matters because the web now asks the server who the caller is on every
page load. Deployed checks **39/40** (the one failure is the deliberate
alarm-subscriber gap, owner decision #1).

**Browser journeys:** **27/27 green** after the merge (it was 12/27 the first
time the lanes landed). The failures were a brand mark that never shrank (every
page 68px too wide at a phone's width), a focus ring a Tailwind utility could
switch off, an `aria-label` that hid the account button's visible text, an
onboarding preview that printed raw JSON in a closed `<details>`, four invented
zeros in the run wizard, two controls both called "History" - and journeys that
had not caught up with deliberate changes (a tab is a link now, actions name
their month, roles are chips, the audit trail shows words).

**Live drive (deployed pilot, real browser):** PASS - signed in through the
hosted UI, 15 routes walked, each rendering its own heading ("Payroll runs",
"My team", "Pre-flight validation", "Reconciliation", "Audit trail", "Home",
"Tenant administration"...), **36 navigations** (the redirect loop was 885),
**zero 401s**, one 403 on `/v1/self/profile` (the pilot's user is not
employee-bound, and the page still renders its heading), and
`/v1/auth/me` answering **200** after the walk plus 30 seconds - the new
server-authoritative session surface holds in production.

**Pilot tenant state (22 Dec):** one tenant ("Demo Company Pvt Ltd"), 5 demo
employees, one legal entity, and now a **bound operator account** - the
pilot's Cognito sub was bound through the product's own admin flow
(`POST /v1/admin/users` -> 201), so `/v1/auth/me` returns a name and an email
and the audit trail resolves actors by name instead of a short uuid. The
employee accounts are still unbound: the SELF surface answers 403 for the
pilot user, which is correct (deny-by-default) until the client's employees
are invited - that is B1, and it needs the client's people, not code.

**Next, in order:** (1) U4 UI gates (axe per route, overflow at six widths,
keyboard journeys, visual baselines, Lighthouse), (2) `node tools/verify-all.mjs
--e2e --deployed` for the committed record, (3) the next deploy carries the
last raw-payload fixes and anything U4 finds, (4) update
`docs/FEATURE-MATRIX.md`, `docs/CONTINUATION.md`.

**Still open (unchanged):** alarm subscriber (owner), SMTP vs S3 acceptance
(owner), recovery window (owner), SME sign-off on ~20 statutory rules, bank and
statutory file formats UNVERIFIED until the destinations accept them, real-data
parallel runs. The U3 API gaps are closed: TDS declarations write on the self
surface (`POST /v1/self/tds-declarations`, tested in `self-attendance` and
`tds-declaration-window`), the employee downloads their own document
(`GET /v1/self/documents/:id/download`), and the `memberships.scopes`
employeeId/entityId widening hole is closed (see `scope.ts` and
`access-scope.integration.test.ts`).

---


## 0. How this programme is run

The governing brief is `docs/MASTER-PILOT-TO-SCALE-PROMPT.md` (phases 0?6 with hard gates).
Evidence lives in `docs/FEATURE-MATRIX.md` ? one row per capability with a real status
(`DONE` / `PARTIAL` / `MISSING` / `BLOCKED_EXTERNAL` / `UNVERIFIED`) and the next action.
Nothing is `DONE` on the strength of a schema, a stub, a page or a summary.

**Phase 0 (in progress):** rebaseline, make the stop-ship items real, align contract and code.
Stop-ship lanes and their owners:

| Lane | Scope | Owner |
|---|---|---|
| Engine statutory correctness (TDS exemption sign, establishment minimums, deduction cap, ages, ESI) | `packages/payroll-engine/**` | agent |
| Financial gates: blockers gate approval/lock, duplicate obligations, idempotency, snapshot completeness, frozen manifest | `apps/api/src/payroll/**`, `bank/**`, `packages/payroll-runner/**`, migrations 0014?0016 | agent |
| Deployment fail-closed: env contract, dev auth impossible in production, image entrypoints, CI | `config.ts`, `auth/**`, `tenancy/**`, `worker/main.ts`, `Dockerfile`, `infra/**`, `.github/**` | agent |
| Rule-pack maker-checker (two authenticated actors) + structural validation | `apps/api/src/rule-packs/**` | done this session |
| Attendance lock enforced in SQL | migrations 0020?0021 | written; apply after the lanes land |

**Do not apply migrations while an agent lane is mid-flight** ? a failed migration in one lane
blocks every later one.

---

## 0.1 Phase 0 outcome (commit f304ae3)

**Closed in Phase 0 (each with a regression test):**

| Item | Where |
|---|---|
| TDS annual-exemption sign error (a capped monthly exemption silently reduced projected taxable salary) | `packages/payroll-engine/src/tds.ts` + regression test |
| Blockers / negative net / invalid state now REFUSE approval and lock, with audited warning acknowledgement | `apps/api/src/payroll/payroll.service.ts`, migration 0014 |
| Run idempotency by request hash, one active run per tenant/period/entity, supersession status | migrations 0014/0016 |
| Per-employee payment-obligation ledger, serialised bank batches | migration 0015, `apps/api/src/bank/**` |
| Snapshot completeness: saved TDS declarations and one-time entries enter the computation; missing salary or attendance is REFUSED, never assumed | `packages/payroll-runner/src/assembler.ts` |
| Frozen run manifest (period, entity, policy, pack versions, engine version, hashes) persisted; retries verify it | migration 0014, `packages/payroll-runner/src/persist.ts` |
| Payroll lock endpoint (the UI already called it) | `POST /v1/payroll/runs/:id/lock` |
| Rule-pack publication by two authenticated actors, with structural validation before storage | `apps/api/src/rule-packs/**` |
| Attendance lock enforced in the database (a locked day can only be unlocked) | migrations 0020/0021 |
| Deployment environment contract matched end to end (owner vs app role, AUTH_MODE, CORS, pool) | `infra/terraform/ecs.tf`, `apps/api/src/config.ts` |
| Production refuses to start without complete Cognito configuration; dev headers impossible when AUTH_MODE=jwt | `apps/api/src/config.ts`, `apps/worker/src/main.ts` |
| Role checks added to sensitive reads | `apps/api/src/**` |
| CI now runs typecheck, unit tests, web typecheck/build, DB integration, RLS verification, both images + a smoke test, Terraform fmt/init/validate | `.github/workflows/**` |
| Container installs made resilient (retries, prefer-offline) | `Dockerfile` |

**Baseline at f304ae3** (history, kept for the record): 3,113 tests green (20 files) - typecheck clean -
~~86 RLS checks, 0 failures (40 tenant tables)~~ (that was the state at the time; today it is **123 checks over 64 tenant tables** - `npm run db:verify`, 21 Dec 2026) - both container images build - web production build 19 routes -
Terraform valid. The live baseline is in section 1.

## 0.2 Phase 1 outcome (identity + hosting)

**Identity (Cognito hosted UI + PKCE + a server-side session):**

| Item | Where |
|---|---|
| The browser holds no token: the session lives in an HttpOnly, Secure, SameSite=Lax cookie | `apps/api/src/auth/auth.controller.ts` |
| The OAuth state is bound to the browser and consumed exactly once, server side | `apps/api/src/session/session.service.ts` |
| Sessions and pending authorisation requests live in Postgres, not in process memory | `apps/api/src/session/session.store.ts`, migration 0022 |
| The database enforces who may read a session: a session id IS the credential | ADR-014, `db/scripts/verify-rls.mjs` |
| Signing out revokes the session everywhere, not just in the browser that asked | `POST /v1/auth/logout` |
| No default signing secret in production: the process refuses to start without one | `apps/api/src/config.ts` |
| The tenant guard accepts the session cookie as well as a bearer token | `apps/api/src/tenancy/tenant.guard.ts` |
| The web app talks to the API with credentials and no localStorage token | `apps/web/src/lib/api.ts` |

**Hosting:** the web app is containerised (`apps/web/Dockerfile`), deployed as an ECS service
behind the ALB with its own target group, and CI builds and pushes all three images.

**Baseline after Phase 1:** 3,139 tests green (22 files) - typecheck clean (api + web) -
**123 RLS checks, 0 failures** (64 tenant tables + 2 identity tables with their own rules; 21 Dec 2026) -
both container images build - web production build 20 routes - Terraform fmt/validate clean.

**Still open, in order:** the bank disbursement maker-checker is the last two-actor hole;
role changes are frozen for the life of a session (8 hours) until the session is destroyed;
the web app and the API must be given a shared cookie domain (Terraform sets it); remote
Terraform state and the GitHub OIDC deploy role; structured logs and alarms; a restore drill.
**Next (Phase 1, what is left):** remote Terraform state and the GitHub OIDC deploy (the role is
written, the remote backend needs a bucket); a restore drill; a CloudWatch dashboard. These need
AWS credentials. Until the Cognito flow has been exercised against a real pool, the product stays in
shadow-calculation mode: no approval-to-payment, no statutory filing.

---

## 0.3 Phase 2 (the pilot vertical slice)

**What was measured, with the numbers:** `node tests/load/pilot-run.mjs --employees 200`
(writes `tests/load/artifacts/pilot-run.json`; the write-up is in
`docs/performance/LOAD-TEST-REPORT.md`).

| Step | Time |
|---|---|
| Import: 200 employees, 200 salary versions, 6,000 attendance days from a 6,000-row CSV | 12.2 s |
| 200 bank accounts, each created and approved by a second person | 6.4 s |
| The payroll run: enqueued | 124 ms |
| **The payroll run: computed by the worker, in chunks of 25 employees** | **6.2 s** |
| Approval by a second user, after acknowledging the warnings | 136 ms |
| Lock | 54 ms |
| Bank file: 200 payment lines | 361 ms |
| **The whole cycle** | **25.5 s** |

(These are the values in `tests/load/artifacts/pilot-run.json` - the artifact the documented command
wrote on 18 Dec 2026. An earlier revision of this table printed 8.8 / 3.4 / 64 ms / 6.3 / 109 / 97 /
379 ms / 19.2 s, which the artifact does not reproduce.)

The money checks all pass: one statement per employee, the statements add up to the run, the
bank's control total is the net, every statement has lines and every line has a trace.

**What is now built for Phase 2:**

| Capability | Where |
|---|---|
| Parallel-run reconciliation: import the incumbent file, compare every employee and component, classify each difference (DATA / RULE / BUG) with a note, and export a hashed report | `apps/api/src/reconciliation/**`, `apps/web/src/app/reconciliation/**`, migration 0023 |
| Mid-period salary revision: the period is paid in slices and the line trace shows which slice produced which amount | `packages/payroll-engine/src/compute.ts`, `packages/payroll-runner/src/assembler.ts` |
| Arrears from a backdated revision: separate, traced lines, paid exactly once (a retry or a later period cannot pay them twice) | `packages/payroll-engine/src/arrears.ts`, migration 0024 |

**What Phase 2 still needs:** a worker under load with several tenants at once, and a run that
fails halfway and is resumed (both measured, neither done); the pilot's own file carried no bank
or TDS columns, so those import paths are covered by their own tests only; off-cycle runs,
mid-month exit and full-and-final; the compliance calendar and filing status.
## 1. Where things stand (verified, not claimed)

| Check | Result |
|---|---|
| Tests | **677 tests across 81 files** (676 passed, 1 timed out) - `npx vitest run` on 21 Dec 2026. The timeout was `readiness-pool.integration.test.ts`'s liveness test; it passes 3/3 in isolation (10.1 s). There is one vitest config and no web test files |
| Type check | clean - `npm run typecheck` (API, worker, packages), `npm run typecheck:web`, `npm run typecheck:e2e` |
| Tenant isolation | **123 checks / 0 failures** against live Postgres - `npm run db:verify`, and the same 123 pass on the DEPLOYED database |
| Property tests | **48 tests / 5 files / 27,100 generated cases** - `npm run test:property:fastcheck` (fast-check, with shrinking) |
| Migration lint | **232 known findings, 0 NEW** over the migrations - `npm run db:lint` (squawk, pinned to PG 17). The "across 48 migrations" that used to stand here was a count of a moving set; the repository had **50** `.sql` files on 21 Dec 2026 (`Get-ChildItem db/migrations/*.sql`) |
| Static analysis | **0 ERROR**, 1 documented warning - `npm run lint:tenancy` (Semgrep, 4 ERROR + 2 WARNING rules) |
| Secret scanning | **no new secrets** in history or index - `npm run lint:secrets` (Gitleaks) |
| Containers | api/worker, web and db-tools all build and push - `infra/scripts/push-images.ps1`, `push-db-tools.ps1` |
| Web app | the build manifest lists **41 routes** (35 static + 6 dynamic) and the source has 38 `page.tsx` + 1 `route.ts` - re-run `cd apps/web && npx next build` for the current count |
| Browser journeys | **26/26 passed (5.0m)** against a LOCAL production build, with the payroll worker running (4 jobs done, 0 failed) - `cd apps/web && npx playwright test`. **These do not exercise the deployed instance** - see the note below |
| Isolation proof | **two full suites at the same time** - one database, one API, one web server; each run with its own tenants, users, worker and context file. Verified at 21/21 each when the suite was 21 journeys; **not re-verified since the suite grew to 26**, so that number is owed |
| Deployed checks | **39/40** - `node tools/deployed-check.mjs`. The single failure is DELIBERATE: the alarms topic has no subscriber |
| Agent readiness | **59/100 (C)** - agentrail-cli against the live CloudFront URL (discovery 100, access 98) |
| Restore drill | **PASSED in 915s** on AWS - 68 tables compared, 0 differences, and the 121-check isolation proof on the restored copy |
| Query plans | **9 hot-path plans hold** (custom and generic) - `node tests/load/query-plans.mjs` |
| Growth | no ADR-017 trigger crossed - `node tests/load/growth-projection.mjs` |

**A note on the test count.** An earlier revision of this table claimed 3,355 passing (57 files),
and a later one 638 across 78 files. Running `npx vitest run` on 21 Dec 2026 gave **677 tests
across 81 files** (676 passed, 1 timed out - the readiness-pool test that passes in isolation).
Counts are replaced by the command that produces them rather than repeated: a count nobody can
reproduce is not evidence.

**The four gates above are the OSS toolchain** (`docs/OSS-TESTING-TOOLCHAIN.md`). They are worth
having, and squawk alone prevents real production incidents. But be clear about their limit: all
four passed **while the defects in §7d existed**. A `SECURITY DEFINER` function taking its tenant
from the caller is not a lint shape, not a generated input, not a migration lock and not a secret.
It is a semantic error. The gates are the floor; directed adversarial testing is what found the
ceiling.

Last commit when this was written: `fbda316` (the audit trail answers from its indexes, the E2E
harness stops sharing files between runs, and the hot paths are measured). On 21 Dec 2026
`git log -1 --oneline` prints `e43e14b`. Tree clean apart from the document updates in the next
section.

## 2. How to run it

```powershell
npm install
npm run db:up              # Postgres 17 in Docker, host port 55432 (5432 is a native Postgres)
npm run db:migrate         # forward-only, checksum-guarded migrations
npm run db:verify          # the isolation proof
npm run db:seed:demo       # demo company: 5 employees + Nov 2026 attendance
npm run start -w @hrms/api # API :3000
npm run dev -w @hrms/web   # web :3001
```

Sign in at <http://localhost:3001/login> with the ids the seed prints
(tenant `222baa86-61b7-48ad-8c85-64c4a8d9c904`, user `11111111-1111-4111-8111-111111111111`,
roles `hr.view,hr.write,payroll.view,payroll.run,payroll.approve,payroll.export,payroll.bank`).
A 300-employee load-test tenant also exists (`d118238c-f79e-488d-bc76-3946852d2ee3`).

Machines without Docker Desktop/WSL2: `db/scripts/local-pg.ps1` runs Postgres from portable
binaries (data dir must be NTFS — `D:` on this machine is FAT32).

## 2.1 Switching the bank payment on

Sending a bank file is refused until the tenant's `bank_payment` feature is on: the layouts are
ours until a bank has confirmed them, and an unvalidated file that moves money is a payment
nobody can trace. The same is true of the statutory exports, except that those always answer
with `verification.status = "UNVERIFIED"` so the operator sees it.

```sql
-- the tenant switches the payment on once the bank has confirmed the layout
UPDATE tenants
   SET feature_flags = jsonb_set(feature_flags, '{bank_payment}', 'true'::jsonb)
 WHERE id = '<tenant id>';
```

```powershell
# and back, if the bank changes its layout
node -e "const pg=require('pg');const c=new pg.Client({connectionString:process.env.DATABASE_URL});
c.connect().then(()=>c.query(\"UPDATE tenants SET feature_flags = feature_flags - 'bank_payment' WHERE id = $1\",[process.argv[1]])).then(()=>c.end())" '<tenant id>'
```
## 2.2 The restore drill

A backup nobody has restored is a hope, not a backup. `node db/scripts/restore-drill.mjs` takes a
full dump, restores it into a scratch database, gives the restored copy its app role, runs the
**isolation proof against the restored copy** (a restore that loses the row-level security is
not a restore), compares the row counts row for row, and drops the scratch.

The last run: 117 checks, 0 failures on the restored copy, 1,820 employees in both the live and
the restored database.

On RDS the same steps are a snapshot and a new instance - the sequence is in `infra/README.md`.
## 3. What the product does (all built)

- **API** (`apps/api`) — the frozen contract in `docs/architecture/API-CONTRACT.md`:
  reference data, employees + versioned salary (ChangeSet semantics), bank accounts with
  maker-checker, TDS declarations, attendance (sheet / manual / CSV import / punches / lock),
  payroll (preview, runs, approve, lock, statements), payslips (HTML/text/JSON), six statutory
  exports, bank files with the disbursement state machine, notifications, audit log with chain
  verification, rule-pack publish, and bulk import (greytHR/Keka/Excel). Every retryable mutation accepts an
  `Idempotency-Key` header (the same key with the same body replays the original response instead of
  acting twice), and every route is rate limited per verified identity - the sign-in paths per IP,
  the rest after the identity is verified.
- **Web** (`apps/web`, Next.js 15) — dashboard, employees (list/create/detail/salary/TDS),
  payroll (runs list, run detail with per-line trace drawer, preview), attendance (overview,
  day grid, import, punches, lock), setup (entities/locations/departments/designations/shifts),
  plus the pre-flight validation report, the searchable audit trail, the compliance calendar, the
  reconciliation workspace, the employee self-service view and the manager view (the team, and one
  inbox of everything awaiting them).
- **Worker** (`apps/worker`) — leased, resumable payroll jobs; the only cross-tenant door is one
  `SECURITY DEFINER` function (`claim_next_job`) that leases a single job.
- **Engine** (`packages/payroll-engine`) — pure, deterministic; PF/EPS/EDLI, ESI, PT (all 36
  states/UTs), LWF, TDS (Income-tax Act 2025, both regimes), wages (Code on Wages 50 % rule),
  gratuity, bonus. Every rule cited in `docs/ALGORITHMS.md`.
- **Infra** (`infra/terraform`) — ap-south-1, minimum-cost pilot shape (ADR-013): single-AZ
  `db.t4g.micro`, no paid interface endpoints, worker on Spot, ~USD 120–135/month.

## 4. The browser walkthrough (what I clicked and what happened)

Sign in → dashboard (headcount 5, run totals, audit feed) → employees → add employee → salary
version (rupees→paise correct) → attendance day grid → payroll run → run detail (totals,
per-employee rows, trace drawer showing rule + formula + rule-pack version) → payslip (renders,
amount in words) → approve (creator refused 400; second user approves) → ECR export (`#~#`
layout). Defects found by this walkthrough and by the agents, all fixed: missing CORS, missing
runs-list endpoint, unbounded preview (OOM under 300 users), N+1 in the employee list, payslip
500 (missing `@Inject`), run-detail crash on first paint, duplicated persistence in the API
(stale, no stored result), ECR delimiter/layout, period selector not wired to screens, and - the
one that needed a new kind of test - **three screens crashed in the browser** (the audit trail, the
compliance calendar, the reconciliation workspace) because a shared form component rendered its own
`<input>` and spread any child element onto it, which React rejects. No test caught it, because no
journey opened those screens.

The browser suite also used to be blind to its own worker: it was spawned with
`stdio: 'ignore'` and never checked, so a worker that died on startup made every journey that
needs a payroll run time out with no evidence anywhere. The setup now writes the worker's output to
`apps/web/e2e/.worker.<run>.log`, FAILS the suite if the worker never says it is starting, and the
teardown prints how many jobs it finished - "the worker finished no jobs" is the first thing a
failing run should say.

**Two suites at the same time used to be impossible, and that was the harness's fault, not the
product's.** The context file and the worker's pid/log had fixed names, so a second suite
overwrote the first one's tenants and the first teardown killed the second's worker; and both
suites ran `next build` into the same `.next` directory, which made the builds collide and took
both suites down. Now the context file, the worker files and the build lock all carry the run's
id, the build is single-flight and staleness-checked (`apps/web/e2e/ensure-web.mjs`), and
**two full suites pass at the same time: 21/21 each** - one database, one API, one web server,
each run with its own tenants, users, worker and context file. That is the isolation evidence:
one run's traffic and data cannot disturb another's.

One honest limit: on this 8 GB box, two suites with two workers each oversubscribe it and the
journeys fail on timing (a payroll POST that had not returned inside five seconds) - not on data.
The proof therefore runs one worker per suite (`E2E_WORKERS=1`), which is a property of the
machine, not of the product.

## 4c. The deployed shape, run locally (ADR-018)

Everything above was built but never *run* as it will be deployed: the local environment was the
source on the host, the dev auth mode, and a direct database connection. So the deployed shape now
runs here too - the same images, the same topology, the app role through PgBouncer, the production
environment contract of fourteen variables, and the production sign-in path (the hosted UI, PKCE,
the session cookie).

**Running it found three defects that nothing else could see:**

| | |
|---|---|
| **The image could not start at all** | the bundle left the workspace packages external, and their package.json points at TypeScript sources - so Node refused to load them. The CI's smoke test would have caught it, and the CI has never run |
| **A fresh database could not migrate** | `0001_platform.sql` created the `idempotency_keys` table and `0045_idempotency_keys.sql` created it again. Every database migrated before 0045 existed was fine, so nothing complained - but a **new deployment** would have failed at 0045 and never run the rate limits, the manager scope or the onboarding templates |
| **The deployed pooler listened on the wrong port** | the image reads `LISTEN_PORT` (5432 by default) while the Terraform's URL and port mapping say 6432 - the deployed API could never have reached its own database |

Each is fixed, and each has a guard: the image's build asserts that no `@hrms/` import survives,
`db/scripts/fresh-migrate-check.mjs` migrates an **empty** database from zero (and it is in the
CI), and the CI's image smoke test now starts the image with the **production** contract and
asserts that the dev headers are refused.

**The production sign-in path is now proved, not assumed.** `tools/production-signin-check.mjs`
drives it in a browser: the hosted-UI button (not the dev form), the authorisation code, the PKCE
exchange, the HttpOnly session cookie on the shared parent domain, **no token in web storage**, and
the property that matters - *a request carrying the dev headers is refused (401)*, because in jwt
mode the headers are not an identity. 9/9 checks.

The journeys were also **not typechecked**: `apps/web/tsconfig.json` includes only `src/**`, so a
typo in `e2e/helper.ts` passed `npm run typecheck:web` and the whole suite then failed with "No tests
found" - which reads as a configuration problem, not a typo. `npm run typecheck:e2e` now covers
`e2e/**` and `playwright.config.ts`, and CI runs it.

Two journeys now guard that class of defect for good: `e2e/pages.spec.ts` visits every route and
fails if any of them renders the framework's error screen, and the audit, pre-flight, compliance and
reconciliation journeys each assert what their screen is FOR.

## 4b. Phase 5 (the repeatable tenant, the drills, the deploy path)

The plan is `docs/PHASE-5-PLAN.md`. What is built:

| Workstream | What it produces | How it is proved |
|---|---|---|
| **A. The onboarding kit** | a tenant template (entities, locations, salary structures, leave types, shifts, statutory registrations, users/roles, feature flags) and an importer that applies it to a new tenant and reports **reconciliation counts and row-level errors** | 7/7 API tests; the browser journey applies a template and reads the counts and the refused row |
| **B. The drills** | duplicate device push, DB timeout, deployment during a payroll run, noisy neighbour, the query plans, the growth projection | each prints numbers and exits non-zero on a violation; `docs/performance/DRILLS.md` |
| **C. The security review** | the written review, two real findings fixed (spreadsheet formula injection at the write boundary; PII copied into the audit log), and dependency/container scanning in CI | `docs/security/SECURITY-REVIEW.md` |
| **D. The deploy path** | the runbook from credentials to a running stack, the remote state bootstrap, the environment-gated OIDC deploy role | `infra/DEPLOY.md`; the plan applies cleanly once credentials exist |
| **E. Query plans and growth** | the plans of every hot path, measured twice (custom and generic), and the projection that says when a table needs partitioning | `docs/performance/QUERY-PLANS.md`, ADR-017 |
| **F. Bounded exports** | the statutory export is built in the API task, so it is **bounded at 2,000 employees** and refuses above it with a message that names the headcount, the limit and the way out | `apps/api/src/exports/exports.service.ts`, `apps/api/test/export-bounded.integration.test.ts` (3/3) |
| **G. The deployed shape, run locally** | the same images, the same topology, the same connection path (the app role through PgBouncer), the production environment contract, and the **production sign-in path** - the hosted UI, PKCE, the session cookie | `infra/docker-compose.local.yml`, ADR-018; `tools/oidc-stand-in-check.mjs` (10/10), `tools/production-signin-check.mjs` (9/9) |

**The noisy-neighbour drill now PASSES**: the payroll run yields between employees, so one
tenant's flood no longer slows another's reads (quiet tenant p95 4,406 ms → **1,209 ms**,
0 timeouts, and the noisy tenant served **7,337** previews in the same window -
`tests/load/artifacts/noisy-neighbour.json`, 18 Dec 2026; an earlier revision printed 1,105 ms and
19,002, which the artifact does not reproduce). The arithmetic is
provably unchanged: `packages/payroll-engine/test/yielding-run.test.ts` (5/5) asserts identical
results, totals, warnings, blockers and run hash.

**What Phase 5 still needs, and who has to do it:**

| Item | Blocked on |
|---|---|
| UAT, statutory dry runs, bank validation, two paid parallel cycles | the client's data, the bank, the SME, the portals |
| The production half of restore/RPO/RTO, dashboards and alerts | AWS credentials and a domain |
| The external half of the security review (scanning the deployed environment) | AWS credentials |

## 5. Performance ? measured, fixed, re-measured

Full write-up with the method: `docs/performance/LOAD-TEST-REPORT.md`. Harness:
`tests/load/load.mjs` (300 VU sessions, 300-employee tenant, ramp + hold, per-endpoint
percentiles).

| Scenario @300 VUs | Before | After |
|---|---|---|
| read-heavy | 37 rps ? p50 3.9 s ? p95 23.4 s | **169 rps ? p50 444 ms ? p95 1.2 s ? 0 errors** |
| payroll preview (unbounded) | 1,841 errors (11 %), **API killed twice** | bounded to ? 100 named employees ? no OOM |
| payroll preview (one employee) | - | p50 24 ms while rejecting: `payroll-300-pool10-20261217-193809.json` records 22,650 requests and 22,650 errors. The preview is bounded to 100 named employees (`payroll.service.ts`). The artifact named `payroll-clean.json` is **not** clean - it is a 300-VU run with 755 errors and p95 57.3 s - so it does not support a "measured clean" claim |

Fixes applied: batched the employee list (52 ? 2 queries), one round trip for
`BEGIN + set_config`, cached the rule packs per tenant (5 s, invalidated on publish), raised
`PG_POOL_MAX` to 50 behind PgBouncer, indexed `employees (tenant_id, created_at DESC)`, and
returned the CTC in the list response so the UI stopped asking for it row by row.

**Measure one scenario at a time.** Two 300-VU runs on this 8 GB laptop produce garbage
numbers (and killed processes).

**Latest read measurement (18 Dec 2026, pool 50, commit `6d45761` area):** 28,769 requests,
143.8 req/s, p50 768 ms, p95 1,571 ms, p99 2,089 ms, **0 errors / 0 timeouts**. The read
p95 < 300 ms target is **still not met at 300 VUs on this machine** and the report says so.
Serially the same endpoints are cheap (a 50-employee page 29.7 ms p50, employee detail 11.4 ms,
attendance sheet 8.3 ms), so the gap is queueing and CPU contention on a shared 8-core / 8 GB box,
not query cost. Closing that gate needs the deployed target environment or horizontal replicas
plus PgBouncer - neither is available to measure today.

**Readiness no longer shares the tenant pool.** `GET /health/ready` used to take a connection from
the same pool as every tenant request, so under load it queued behind the traffic it was supposed
to judge (measured p95 684 ms while liveness stayed at 110 ms) - a probe that can mark a healthy
pod unready exactly when traffic is high. `DatabaseService` now has a dedicated 2-slot probe pool
with a 2 s connection timeout. `apps/api/test/readiness-pool.integration.test.ts` proves it: with
every tenant-pool slot held open by a real in-flight transaction, readiness still answers 200 in
under 2 s, while a control tenant request demonstrably does queue.

## 6. Before the pilot — the real gate

1. **The parallel run**: import the client's last 2–3 months and reconcile to the rupee against
   their incumbent. Nothing else proves the numbers. Needs their data (structures, employees,
   payroll output, challans).
2. **Statutory file formats against the live portals** — see
   `docs/compliance/FILE-FORMAT-VALIDATION.md`. ECR is now in the published `#~#` layout; ESI
   must be an `.xls` with 6 columns; 24Q is fixed-width + FVU (Form 138); HDFC uses an Excel
   template; SBI/Axis formats are "mutually agreed" with each bank. These need portal logins
   and bank relationship managers — a human must obtain them.
3. **AWS deploy** — blocked on credentials (see §7).
4. **Six states unencoded** (Meghalaya, Sikkim, Manipur, Puducherry, Jharkhand, TN outside
   Greater Chennai): each local body sets its own slab, and no verified rate set exists, so the
   engine fails loudly rather than guessing. Kerala's general LWF is now encoded; the separate
   Kerala Shops & CE fund is not. Encode before selling into those states.
5. **ESI wage base**: the engine follows the statute (s.2(88) wages); the ESIC portal still reads
   gross. Flagged for the SME — the number changes if the inspector expects the portal's reading.

## 7. AWS — the pilot deployment (19 Dec 2026)

**The account exists and the stack is deployed.** Account `932432120879`,
region `ap-south-1` (fixed for DPDP residency), Terraform state in S3
(`hrms-prod-tfstate`) with a DynamoDB lock table. The first deployment is a
**test** one: `use_cloudfront = true`, so the app is served on CloudFront's own
free HTTPS hostname `d2fra7jilxrhj8.cloudfront.net` with no domain to buy and
no certificate to issue. The API and the web app share that hostname and the
ALB splits them by path (`/v1/*` and `/health*` to the API, everything else to
the web app); the session cookie is host-only.

The runbook is `infra/DEPLOY.md`. What is deployed and what is still missing:

| | |
|---|---|
| VPC, ALB, WAF, NAT, RDS (`db.t4g.micro`), Cognito, ECR, ECS (api/worker/web/pgbouncer), CloudFront, S3, KMS, SNS | created |
| The remote state and the lock table | created (`infra/scripts/bootstrap-backend.ps1`) |
| The images | pushed to ECR; the repositories are IMMUTABLE, so every build needs a new tag |
| The migrations and the isolation proof | run as a one-off ECS task inside the VPC (`infra/scripts/run-db-task.ps1`) - the database has no public endpoint |
| The first real user | `infra/scripts/create-test-user.ps1` - there is no self-service signup screen yet |
| The alarm email | **not set**: the account contact carries no email, so the eight alarms have no subscriber. Set `alarm_email` and apply again. |
| The RDS restore drill on RDS | pending (`infra/scripts/restore-drill-rds.ps1`) |

### Seven things the deployment found that nothing else could

Every one of these was invisible until a real task ran on real
infrastructure, and every one is now fixed and committed.

1. **`pg` 8.23 verifies the certificate chain even for `sslmode=require`.**
   RDS is signed by Amazon's own root CA, which is not in Node's trust store,
   so the deployed migration task failed with `SELF_SIGNED_CERT_IN_CHAIN`. The
   wire was encrypted; the VERIFICATION had nowhere to find the root. The fix
   is the RDS CA bundle in `certs/`, copied into the images and named by the
   connection string (`sslmode=verify-full&sslrootcert=...`). The deployed
   certificate's CN and SAN are the RDS endpoint and its issuer chains to the
   ap-south-1 root in that bundle - measured from inside the VPC.
2. **Fargate injects its own `HOSTNAME`**, so the Next.js standalone server
   bound to the task's private DNS name instead of `0.0.0.0` - and the
   container's own health check, which asks `127.0.0.1`, could not reach it.
   Every web task was killed as UNHEALTHY while serving the load balancer
   perfectly well. The bind address is now set in the START COMMAND, which
   nothing outside the container can override.
3. **The database accepted only the PgBouncer group.** The API's owner pool
   and the rate-limit buckets connect straight to RDS (the app role cannot see
   them), so the deployed API could not open its owner pool at all. The
   database now carries a second group for the api tasks - and the api group
   itself accepts traffic only from the load balancer.

   The second group exists because a security group's `description` cannot be
   changed in place: EC2 has no API for it, so editing it makes Terraform
   REPLACE the group, and replacing a group an RDS instance is attached to
   means detaching the instance's network interface - which AWS refuses,
   because that ENI belongs to RDS. A second group is added to
   `vpc_security_group_ids` in place, and the first group keeps its true
   description: it really does only let PgBouncer in.
4. **A 64-character password is not a 32-byte key.** The encryption key came
   from `random_password` (64 random CHARACTERS) and the API accepts only
   base64 or hex, so the deployed API refused to start. `random_id` with
   `byte_length = 32` gives 32 random BYTES, and `.hex` renders them as the
   64 hex characters the API accepts.
5. **PostgreSQL 16 will not let a non-superuser alter a role's superuser
   attribute.** The RDS master has CREATEROLE and is NOT a superuser, so
   `ALTER ROLE hrms_app ... NOSUPERUSER` was refused ("permission denied to
   alter role"). The attribute was already correct (the migration creates the
   role with it), so the ALTER now grants LOGIN and sets the password only -
   and the security attributes are VERIFIED afterwards, failing the bootstrap
   if they are ever wrong.
6. **`pg` sends a pool-level `statement_timeout` as a STARTUP PARAMETER, and
   PgBouncer refuses it** (`08P01 unsupported startup parameter`). The
   readiness probe set it on its pool, so every probe connection failed and
   the load balancer marked the task unhealthy - while every real request
   worked, because the request pool does not set it. The timeout is now
   applied per query, where the pooler passes it through. Measured in the
   VPC: a connect to the pooler takes 186 ms.
7. **`NODE_ENV` was the environment NAME (`prod`), not `production`** - so
   the API's fail-closed contract did not engage in production, and the
   session cookie was issued WITHOUT `Secure`, which a browser refuses to
   keep. Every deployed environment is now `production`; only a laptop is
   `development`.

### The deployed stack, verified through five doors

`node tools/deployed-check.mjs` checks the deployment the way a pilot user
reaches it - the edge, the origin, the services, the database and the
identity - and then the three behaviours that decide whether the product can
be used at all. **20 of 20 checks pass** (19 Dec 2026, commit `2ae3d98`):
the web app serves over TLS through CloudFront, the API answers `/health`
through the same hostname and directly through the load balancer, the API
target is HEALTHY, all four ECS services run 1/1, 44 migrations were applied
to 68 tables at that date (the repository held **50** `.sql` files on 21 Dec
2026; count them with `Get-ChildItem db/migrations/*.sql` and read the applied
count with `node db/scripts/migrate.mjs --status`), the app role is a plain login role, the hosted UI is live, the
callback URL is this deployment, an unauthenticated request is refused with
401, the session cookie carries `Secure`, and CORS names the deployed origin.

### The account is on the FREE TIER

RDS refuses more than **one day** of automated backup retention on a free-tier
account (`FreeTierRestrictionError`), so `db_backup_retention_days = 1` until
the account is upgraded. The PITR window is therefore one day, not seven -
which is short for payroll data and is a real risk to raise with the account
owner.

### This machine ran out of disk

The C: drive reached 0 bytes free, which killed Docker Desktop mid-build
(`EROFS`) and took the local stack with it. Reclaimed: the Terraform plugin
cache moved to `E:\hrms-tfdata` (with a junction so no script needs an
environment variable), the OpenCode scratch files moved to `E:\opencode-temp`,
Docker's WSL disk image moved to `E:\DockerData`, and 9.3 GB of Docker build
cache pruned. **Check the free space before the next build.**

### The code is on GitHub

`https://github.com/shauryaojaswa/hrms-pilot` (public), with the CI and
deploy workflows. Pushing a workflow file needs the `workflow` scope on the
token, which the `gh` CLI's OAuth token does not carry by default:
`gh auth refresh -h github.com -s workflow`.

## 7b. Agent readiness - Agentrail (19 Dec 2026)

[Agentrail](https://github.com/agentrail-co/agentrail) is an open-source "agent
experience" platform: a 139-check readiness scanner (`npx agentrail-cli check
<url>`), a GitHub Action, and passive SDKs. It was integrated because the
product's real readers are increasingly agents, and nothing was checking what
an agent actually sees.

**Baseline, against the deployed pilot: 25/100 (F).** The entry page returned
eight characters of text to a client with no JavaScript - `AppShell` rendered
its "Loading" placeholder during SSR, so every route was an empty shell to a
crawler. Thirteen findings.

**After the fixes, measured against the production build of the same code:
59/100 (C).** Discovery 100, access 98. The full run is reproducible:

```sh
npx agentrail-cli@latest check https://d2fra7jilxrhj8.cloudfront.net
```

What changed, and why each one is right for a payroll product and not
score-chasing:

| Change | Why it is correct anyway |
| --- | --- |
| The entry page, and `/about` `/contact` `/privacy`, are server rendered | A product description that only exists after JavaScript runs is invisible to every non-browser reader - including the ones indexing it |
| A product route reached with no session says what it is (`SessionRequired`) | `/payroll` was rendering "Loading" to a crawler; it now explains the payroll run lifecycle and says it needs a session |
| `llms.txt`, `agents.md`, `index.md` | Real documentation for agents, including that they **may not approve, lock or export payroll** - those are maker-checker actions for a human |
| `/.well-known/ard.json` written from the request host | An ARD identifier is only trustworthy when its publisher is the host serving it; hard-coding the distribution hostname would break the day a custom domain appears |
| Content negotiation: `Accept: text/markdown` gets Markdown, both say `Vary: Accept` | One page, two representations. Without `Vary` a shared cache may hand prose to a browser |
| A 404 explains itself in Markdown to a client that asked for Markdown, and stays HTML for a browser | The scanner asks for a bogus URL twice - once as HTML, once as Markdown. Serving one format to both is wrong for one of them |
| JSON-LD (Organization + SoftwareApplication) with `contactPoint` and `address` | Says what the product is to a machine reading the page |

`tools/deployed-check.mjs` grew a **seventh section** covering exactly this
surface (server-rendered text, the Markdown answers and their `Vary`, the
Markdown 404, the discovery documents, the ARD catalogue and its anchored
identifiers, the trust pages, and a product route with no session) so a
regression here fails the suite that already gates the deployment.

**The one finding deliberately left unfixed:** `json-ld-entity-linking` wants two
or more external profiles in `sameAs`. Only one exists - this project's public
repository. Inventing a second would make the structured data a lie, and
structured data that lies is worse than structured data that is merely short.

Second wave from the same research (`docs/OSS-TESTING-TOOLCHAIN.md`): property
tests with `fast-check`, mutation testing with Stryker, OpenAPI fuzzing with
Schemathesis, `Semgrep`+`Gitleaks` for the tenancy escape hatch, and `squawk`
for the migrations - the report found 63 non-`CONCURRENTLY` `CREATE INDEX`
statements that would block writes on the live database.

## 7c. The pilot gate - where every gate stands (20 Dec 2026)

The brief's Gate 5 is: *"the defined production environment meets all SLOs and security gates; the
first client signs off the parallel runs and statutory reconciliation; restore and failure drills
pass; a second tenant is onboarded in under one business day without engineering changes. Do not
declare production go-live while bank formats, statutory formats, legal interpretations, or
real-data reconciliation remain unverified."*

### Closed by engineering, with the evidence

| Gate item | Where it stands | Evidence |
|---|---|---|
| the environment runs and is watched | **closed, with one deliberate failure** | `tools/deployed-check.mjs` - the last recorded run was **39/40** (21 Dec 2026; §7e), through five independent doors plus the agent-facing surface. The single failure is the alarm topic with no subscriber. This row previously said 39/39 and an earlier run said 20 of 20; the check count changes with the tool version, so re-run it. All four ECS services on one immutable image tag; the stack is `ap-south-1`, single-AZ, on the free tier (ADR-013) |
| SLOs | **partly met - the read latency target is NOT met at 300 VUs** | `docs/performance/LOAD-TEST-REPORT.md`: read p95 at 300 VUs is **1,229 ms** (`read-fixed.json`), **1,571 ms** (`read-300-pool50-20261218-061652.json`) and **2,013 ms** (`read-300-pool50-20261218-113545.json`) against the **300 ms** target; only the 30-VU run passes (p95 161 ms). A 200-employee run computes in 6.2 s (under 30 s) per `pilot-run.json`. The 300-concurrent-device-session SLO has **no artifact** in this repository, so it is not evidenced here. The previous "closed" row was contradicted by these artifacts and by §5 of this same document |
| security gates | **closed for what can be closed here** | the RLS proof over every tenant table (**123 checks** on 21 Dec 2026 - `npm run db:verify`); the tenancy escape hatches now have a **gate** (`npm run lint:tenancy` - 4 ERROR rules, 0 findings); the secrets have a **gate** (`npm run lint:secrets` - 0 new); dependency and container scanning in CI; the deployment refuses by default |
| restore and failure drills | **PASSED on AWS, 20 Dec 2026** | `infra/scripts/restore-drill-rds.ps1` - **`== restore drill PASSED in 915s ==`**. Snapshot to a NEW instance (612s), then **68 tables compared, 0 differences** (row for row), then the full isolation proof on the restored copy: **121 checks, 0 failures** at that time (the verifier reports **123** today) - 64 tenant-scoped tables with RLS enabled and forced, two tenants provisioned, and neither can see, count, write or reach the other's rows. Both the instance and the snapshot are deleted afterwards. This drill had never completed before: it previously failed with `SELF_SIGNED_CERT_IN_CHAIN` and then blamed "row counts differ" when it had never compared a row |
| a second tenant, without engineering changes | **the path exists** | the onboarding template (`POST /v1/onboarding/templates`, applied from the screen) produces reconciliation counts and row-level errors; the isolation proof provisions two tenants and shows that neither can reach the other's rows. The clock on "under one business day" has not been run by a second person |
| the runbooks | **closed** | `docs/RUNBOOKS.md` - the incident, payroll-resumption, rule-pack-rollback and tenant-onboarding procedures, written against commands that exist and are run. The payroll resumption path is also proven by a test: *"a failed chunk is resumed and completes"* |
| agent readiness | **closed** | Agentrail **59/100 (C)** against the live deployment, up from **25/100 (F)**. Discovery 100, access 98. The score is a CI gate now (`agent-surface`), so it cannot regress silently |

### Owed, and by whom

None of these can be closed by more engineering.

| Item | Owner | Why it is not ours to close |
|---|---|---|
| the first client's sign-off on the parallel runs and the statutory reconciliation | the client's payroll owner | the brief is explicit: *"here is what the parallel run found, classified, with a signed report"* - the signature is the client's |
| the bank template, and a validation contact | the client | the incumbent's file layout is not ours to guess; the reconciliation workspace compares against the client's own file |
| the statutory portal dry runs (EPFO, ESIC, state, TDS) | the client | only a portal validates a layout, and we have no portal access |
| the biometric device model, protocol, credentials, a test device | the client | the device is theirs; ours is the ingestion contract, which is built and drilled |
| the payroll SME decisions on every open item in `docs/ALGORITHMS.md` | the client's SME/counsel | six states are deliberately unencoded and the Kerala Shops & CE fund is not modelled, because guessing a rate is worse than refusing to encode it |
| **the alarm subscriber** | the product owner | the eight alarms publish to a topic with **no subscriber** - an alarm would fire into a void. `deployed-check` now fails until an address is subscribed, so the gap is visible instead of silent |
| **the database recovery window** | the product owner | PITR is **one day**, not seven: RDS refuses more on the free tier. Recoverable to any point in the last 24 hours, and not one second before that. `docs/RPO-RTO.md` says so and names the two ways to close it |
| the support rota, the escalation contacts, and a rehearsal of the runbooks by somebody who did not write them | the product owner | a runbook that has only been read is not a runbook |

### The session cookie that vanished mid-session — SOLVED

**The cause was not the cookie, the session row, or the signing key.** It was a database outage
being reported to the browser as an authentication failure.

The guard resolved the session cookie inside a `try` whose `catch` turned **any** failure into a
401. But resolving a cookie is a *database read*: the cookie is verified, then the row behind it is
read. When the database could not be reached, that read threw, and the catch reported it as "you are
not signed in".

The browser believed it. The web app's 401 handler sends the user to the identity provider, so
**every signed-in user was signed out because the database was briefly down** — and had to go
through Cognito again.

The deployed logs have it exactly, to the second:

| Time (19 Dec) | Event |
|---|---|
| 08:52:49 | `/v1/auth/callback` → 302, the session cookie is issued |
| 08:52:49–08:53:08 | ~20 requests, all **200** — the session works |
| **08:52:56** | `/health/ready` → **503 `database unreachable`** |
| **08:53:02** | `/health/ready` → **503 `database unreachable`** |
| 08:53:21 | `/v1/employees` → **401**, then a burst of 401s, then the app re-signs-in |

What was ruled out, and how:

| Hypothesis | Verdict |
|---|---|
| The API clears the cookie by accident | **No** — the API has exactly two places that touch it: set on the OAuth callback, cleared on sign-out |
| The signing key changed | **No** — a cookie minted from the deployed secret with the deployed code is **accepted** by the deployed API (HTTP 200), and the expiry round-trips **exactly** (drift 0 ms) |
| The row was missing or expired | **No** — the same probe creates a row and the API reads it back and answers 200 |
| The browser is on a different origin | **No** — the web app and the API share one hostname, and the cookie is host-only, `Secure`, `HttpOnly`, `SameSite=Lax`, `Path=/` |
| The `Set-Cookie` is malformed | **No** — the deployed API emits `Max-Age=28800; Path=/; Expires=<+8h>; HttpOnly; Secure; SameSite=Lax`, which is a valid persistent cookie |

**The fix:** a store that cannot be *reached* is a **503** — retry, do not sign in again. A caller
with no credential is still a 401, and it now says `no_session` rather than `missing_header` (a
browser holds no token; complaining about an `Authorization` header the caller was never supposed
to send sent the diagnosis in the wrong direction). Four tests pin it:
`apps/api/test/unit/tenant-guard.test.ts`.

The probe is a repository tool now — `tools/session-probe/run.ps1`, running
`db/scripts/probe-session.cjs` inside the db-tools image. It ships in the image because an ECS
container override is capped at 8192 bytes and a base64 program does not fit in it.

### Known gaps in the deployed stack

| Gap | Why it matters | What it would take |
|---|---|---|
| **the load balancer writes no access log** | a request through the edge leaves no trace of the `Host`, the `Cookie` header or the client address. Chasing the session bug meant reasoning from the API's own log, which cannot show what the browser actually sent | ALB access logs to S3 with a short lifecycle, and a `Host`/`Cookie`-free way to query them. Cheap, and it would have answered the cookie question in one query instead of three |
| the CloudWatch log group keeps **14 days** | a question asked in month five cannot be answered | a longer retention, or a monthly export to S3. The cost of 30 days of logs is small next to the cost of an unanswerable question |
| **the account is on the free tier** | PITR is capped at one day, and the RDS root certificate had to be fetched by hand | upgrading the account; ADR-013 records the shape and the trigger |
| the ALB runs a **single availability zone** | an AZ failure is a restore, not a failover | `rds_multi_az` is already a variable. The trigger is written down: two clients, or a month-end window overlapping maintenance |

### Resuming the three AWS-dependent steps

The `aws login` session on this machine expired and the AWS CLI needs the **root user's**
console sign-in to get a new one (the account has multi-session disabled, so a console session
does not carry over). Run this in a terminal:

```sh
aws login      # opens the browser; sign in as the root user
```

Then, in one pass:

```sh
# 1. Deploy the two API fixes (the probe timeout that never worked, and the
#    no_session error code).
.\infra\scripts\push-images.ps1 -ApiBaseUrl 'https://d2fra7jilxrhj8.cloudfront.net'
#    -> put the printed tag in infra/terraform/envs/prod.tfvars, then:
terraform -chdir=infra/terraform apply -auto-approve '-var-file=envs/prod.tfvars'

# 2. The RDS restore drill, to an actual pass. It snapshots, restores to a NEW
#    instance, compares row for row, re-runs the isolation proof on the copy,
#    and deletes both.
.\infra\scripts\restore-drill-rds.ps1

# 3. The session-cookie bisection. It reads the session secret, takes a live
#    session row, mints the cookie exactly the way the API mints it, and asks
#    the DEPLOYED API who it is - without ever printing the secret. The same
#    run also proves a failed payroll run can record that it failed.
.\tools\session-probe\run.ps1

# 4. Prove it all again.
node tools\deployed-check.mjs
npx --yes agentrail-cli@0.3.1 check https://d2fra7jilxrhj8.cloudfront.net
```

**Note on the quoted `-var-file=...`:** Windows PowerShell 5.1 splits an unquoted
`-flag=value` argument at the `=`, and Terraform then reads `envs/prod` as a plan file. The
quotes are required.

### What is not claimed

The pilot is deployed, monitored in every way that does not need a human, and exercised: **26
browser journeys, 677 tests across 81 files (measured 21 Dec 2026), `tools/deployed-check.mjs` 39/40, Agentrail 59/100**, and the RDS
restore drill has now **passed on AWS** - a real snapshot, a real restore, 68 tables compared row
for row with zero differences, and the full 121-check isolation proof on the restored copy. The
single failing check is deliberate: the alarm topic has **no subscriber**, so an alarm would fire
into a void. It is **not** signed off, and nothing here says it is. The gap
between "deployed and proven" and "a client pays with it" is the client's statutory validation,
the client's sign-off, and the two items above that need a named human owner.

## 7d. What adversarial testing found (20 Dec 2026)

A directed agent was told to **break the product, not confirm it**. It found 10 defects and proved
each with an observed failure - not an inference. A second agent then fixed them. Every failure
below was reproduced against a local Postgres 17 with the migration set applied locally (45 at that
time; the repository holds 50 `.sql` files on 21 Dec 2026 - `Get-ChildItem db/migrations/*.sql`).

| # | Defect | File | Why it mattered |
|---|---|---|---|
| D2 | the legal entity was missing from the payroll idempotency key | `apps/api/src/payroll/payroll.service.ts` | **the second legal entity was never paid for that period** |
| D3 | the entity-scope check was skipped on the idempotent-replay path | `payroll.service.ts` | **authorisation bypass** - 201 where 403 was required |
| D4 | `runKind` was missing from the async idempotency key | `payroll.service.ts` | **an ARREARS run was never created and never paid**, while the caller was told one existed |
| D6 | a `SECURITY DEFINER` purge took its tenant from the caller | `db/migrations/0032_privacy.sql` | with tenant A's context it **deleted tenant B's punch row** |
| D1 | a pay *decrease* was emitted as a pay *increase* | `packages/payroll-engine/src/arrears.ts` | a correction that reduced pay **paid the overpayment again** |
| D9 | establishment minimums were never added to the employer's cost | `packages/payroll-engine/src/compute.ts` | the employer's remittance was understated - ₹375 for one employee, scaling with headcount |
| D7 | the session table's policies carried no tenant predicate | `db/migrations/0022_identity_sessions.sql` | the session id was a **global** credential: readable and deletable with no tenant context |
| D5 | the idempotency key hashed `employeeIds` in the caller's order | `payroll.service.ts` | a retry answered 409 instead of replaying the original run |
| D8 | the duplicate-bank-file refusal leaked an internal constraint name | `apps/api/src/bank/bank.service.ts` | the same condition answered 400 or 409 depending on interleaving |
| D10 | the run hash depended on input order | `packages/payroll-engine/src/compute.ts` | latent - production orders by `employee_code` |
| D11 | a store outage was a 401 in `SessionAuthGuard` | `apps/api/src/session/session.guard.ts` | latent - no controller used that guard |

**What it attacked and could not break** is as important: tenant isolation through aggregates,
subqueries, CTEs, `INSERT ... SELECT`, `UPDATE ... RETURNING` and cross-tenant foreign keys; session
forgery including a cookie signed with a foreign HMAC key; maker-checker (self-approval refused,
two concurrent approvals produced exactly one); idempotent replay of the original response; and
server-side role enforcement on 12 money routes. A duplicate payroll for a period **could not be
created** - `payroll_runs_active_uq` blocked it - so on D2/D4/D5 the *money* was safe even where the
API's answer was wrong.

Two lessons worth keeping:

1. **A test can be unable to fail for the reason it names.** The biometric test read the row back
   inside tenant A's context, so RLS hid it: the count was 0 whether or not the row was deleted.
   It could never have passed, and could never have failed for the right reason. It now reads as
   the platform role *and* asserts tenant A's view is empty - strictly stronger.
2. **A test can encode a defect as a requirement.** Two bank-file tests asserted `expect(live.rows.length).toBe(2)`
   with the comment "the batch table itself is unprotected". They passed only because the test's
   own insert skipped the guard. Replaced with positive invariants, then proved non-vacuous by
   dropping the index and watching them fail.

Both were found by refusing to accept "the test is wrong" on the agent's word - the claim was
checked against the code, and only then acted on.

## 7e. What was actually proved about the DEPLOYED stack (21 Dec 2026)

A table that mixes local and deployed evidence is misleading, so they are separated here.

**Proved against the deployed instance:**

| Evidence | How |
|---|---|
| Migrations 0049-0052 applied | the migration task reported `applied 4 migration(s)` |
| RLS isolation | `verify-rls.mjs` run IN the VPC: **123 checks, 0 failures** |
| Configuration and reachability | `node tools/deployed-check.mjs`: **39/40** (the failure is the alarm subscriber) |
| Agent surface | agentrail-cli against the live CloudFront URL: **59/100 (C)** |
| The new routes are live and deny-by-default | `GET /v1/payroll/payslips/:id/pdf` → **401**, `POST /v1/importers/xlsx` → **401**, `GET /v1/exports/esi.xlsx` → **401** |

**Not proved against the deployed instance:**

- **The 26 browser journeys run against a LOCAL production build.** No browser has driven the
  deployed application since the new capabilities shipped.
- The new email capability is **not configured** in the deployed stack - see below.

**The font question IS closed, without writing to any tenant.** A 401 proves a route exists and is
guarded; it does not prove the PDF renders. The rupee sign is exactly the glyph that fails
silently - `₹` (U+20B9) encodes to byte `0xB9`, which WinAnsi reads as a superscript one - and it
would never show up as a status code.

So it was settled by digest instead of by data. The golden-tested renderer proves the rupee glyph
renders with a given font; a one-off task on the **deployed** api image (`v1-20261220-15e7a41`)
listed `/app/assets` inside the running container:

| File | Deployed md5 | Repo md5 | |
|---|---|---|---|
| `NotoSans-Regular.ttf` | `2c157a50aeb376ee5a69032d7813ffb2` | `2c157a50aeb376ee5a69032d7813ffb2` | identical |
| `NotoSans-Bold.ttf` | `8bedd188f4c137b79409d437de74f91f` | `8bedd188f4c137b79409d437de74f91f` | identical |
| `LICENSE-OFL.txt` | `fce5baa9b16328f04e2afc29f6e4e882` | `fce5baa9b16328f04e2afc29f6e4e882` | identical |

**The deployed container holds byte-identical fonts to the ones the golden tests use, so it can
render a payslip.** No tenant data was read or written to prove it.

What remains unproven is only the last hop: the *endpoint* serving a PDF end to end in production
needs a payslip row in the tenant, and the pilot tenant's one payroll run predates payslip
storage (the endpoint answers `404 no computed payslip for this employee and run`). Creating a
payroll run in the deployed tenant is a production write and has not been done.

### A silent failure on the payslip delivery path - FIXED

`apps/api/src/release/release-channel.ts` had two defects that combined into a payroll incident:

1. `FileDeliveryAdapter` defaulted its root to a **Windows development path**
   (`D:/code/cache/temp/opencode/hrms-payslips`). `DOCUMENT_STORE_PATH` is set in local compose
   and in tests, and **nowhere in Terraform**.
2. `buildAdapter` **silently degraded**: asked for an EMAIL channel with no `SMTP_HOST`, it returned
   a file adapter instead of failing.

So a payslip released on the EMAIL channel in production was written to a Windows path inside an
ephemeral Fargate container, destroyed when the task was replaced, and **the caller was told the
delivery succeeded**. The employee never received their payslip and nobody was told.

The intended destination was already provisioned and unused: `aws_s3_bucket.documents` exists and
`iam.tf` grants `payslips/*`, but nothing wrote to it.

**Fixed in `022c66b`.** The refusal shape was chosen by *where it lands*:

- `buildAdapter` **throws** before anything records a success. It is called before the
  `payroll_releases` insert, so a misconfigured channel means: no release row, no delivery rows,
  the run stays `LOCKED`, and the API answers **503 naming the missing configuration**. The
  alternative - rejecting each delivery - would have marked every employee `FAILED`, **published
  the run**, and answered `PARTIAL`: a release that looks like it happened.
- Two error classes, deliberately separate: `DeliveryConfigurationError` (the deployment cannot
  deliver - knowable before the first attempt) and `UnknownDeliveryChannelError` (the request asked
  for a channel that does not exist, which previously fell through to a no-op the same way).
- The Windows default is gone. A test now reads every file under `apps/api/src/release/` and fails
  if a Windows path or the old store name reappears.
- A real **S3** destination was implemented, using the bucket and IAM grant that already existed.
  Tenant isolation is in the interface, not by convention: the store's methods take
  `(tenantId, name)` and never a raw key, the key is built as `payslips/<tenant>/<name>`, and a
  name that tries to climb out of that prefix is refused before a request is made. Every
  `PutObject` carries `ServerSideEncryption: 'aws:kms'`, and the bucket policy denies uploads
  without it.

**Still not proven against real S3** at the time of writing - the path was exercised against a
faked S3 client, because the agent had no AWS access. That gap is being closed.

### The same defect, one route over - FIXED

`apps/api/src/notifications/notification-transport.ts` had the identical shape on a neighbouring
path: `LoggingNotificationTransport` logged the message and returned
`{ providerMessageId: 'log-<id>' }` - **a reported delivery for a message that was never sent** -
and it is the **default binding in production** (`notifications.module.ts:14`). A second gap
sat behind it: `sendPending()` was only reachable from a controller endpoint, so in production
nothing drained the notification outbox on a schedule.

**Fixed.** The refusal shape follows the release path, and it lands in the same place: **before**
anything records a success.

- The transport REFUSES. `LoggingNotificationTransport` now logs what *would* be sent and throws
  `NotificationConfigurationError` - it is structurally incapable of returning a provider message
  id, so no code path can turn it into a `SENT` row. `buildNotificationTransport()` is the seam a
  real provider plugs into (`NOTIFICATION_PROVIDER`); a provider this build does not have is
  refused by name.
- **A configuration refusal is not a delivery failure**, and the two are different classes and
  different persisted states: a provider that refused the message is `FAILED` (dead, with the
  provider's reason); a deployment that cannot send at all leaves the row `QUEUED` (still owed,
  with the missing configuration on the row) and the drain counts it as `refused`. The endpoint
  answers **503** with the reason when nothing at all could be sent - never 200 with a row of
  zeros.
- **The outbox drains.** Migration `0054` gives `notifications` the lease columns the `jobs`
  table already has and adds `claim_pending_notifications(...)`: the one cross-tenant door,
  exactly like `claim_next_job`. The worker calls it on every pass of its existing job loop and
  delivers each claimed row inside that tenant's own transaction, where RLS applies. The claim
  returns only `(id, tenant_id)` - never a recipient, a subject or a body.
- Tenant isolation is proved, not assumed: a claimed row that is read in the wrong tenant's
  context is simply not there (`skipped`), the app role without a tenant context sees no
  notification at all, and tenant B's drain cannot move tenant A's row.


## 7f. Phase B slices, the UI close-out and the signed-in Lighthouse (22-23 Dec 2026)

**Live:** `v1-20261222-07b88ac`, deployed checks **39/40** (the one failure is the alarm topic with no
subscriber). Before it: UI gates `6cea1e5`, run `failureReason` `ec38c6f`, the container CVE fix
(npm/npx removed from the runtime images, busybox upgraded: 39 CRITICAL/HIGH to 0) and the CI repair
(all 13 gates green except `Deploy (OIDC)`, which has no OIDC trust role yet).

**Pushed but NOT deployed yet** - AWS credentials expired; the owner needs `aws login` / `aws sso login`,
then deploy from the main repo tree (its CRLF migration files match production's checksum ledger):

- `87bb8d0` B1 employee self-onboarding: `/self/onboarding`, `/employees/[id]/onboarding`,
  `/employees/[id]/letters`; checklist and three gates; audited maker-checker override. Identity
  verification stays a seam (`NoopVerifier` returns `NOT_VERIFIED`; the DB refuses `VERIFIED` without
  provider evidence).
- `4cc98ba` B2 Form 16 / 130 certificate + self TDS declarations + declaration window.
- `1d37277` B3 manager bulk decisions + 6 notification producers.
- `2d27c4a` integration: nav, route-gate sweep for the three new routes.
- `f2978d6` browser Idempotency-Key minted when a confirmation opens; CORS allows the header.
- `5a36f47` PAYSLIP_RELEASED producer after delivery; test proves one notification and that a second
  release is refused.
- `242f1b1` override pre-flight finding names the grantor (test asserts name present, UUID absent).
- `4e76cb7` run page override banner reads `/v1/onboarding/preflight?period=`; a read failure leaves
  the banner off.
- `8ffc133` TAN and editable reference data: migration `0070_legal_entity_tan.sql` (nullable
  `legal_entities.tan`, applied locally only), five `PATCH :id` routes (legal entity, work location,
  department, designation, shift) with validation, `hr.write`, tenant isolation and a department
  cycle check; the certificate prints the recorded TAN; setup Edit buttons no longer 404. Tests:
  `legal-entity-patch` (8), `reference-patch` (9), TAN in `tds-declaration-window`; setup browser
  journey edits a department and a designation.
- `d8c4766` the pre-flight report now includes the onboarding module's `DOCUMENTS_INCOMPLETE`
  findings, read before `runReport`'s `withTenant` transaction opens (`withTenant` is not
  re-entrant). A missing required document is a BLOCKER and keeps the employee out of `readyCount`;
  an audited override leaves the finding as a WARNING carrying `overrideId` and the grantor's name;
  the stored report keeps each version as it was generated.
- `563129d` Lighthouse slice: `tools/lighthouse-run.mjs` signs in through CDP (dev identity seeded
  into a throwaway profile), records Final URL and flags redirects; adds `apps/web/src/app/icon.svg`
  (no `/favicon.ico` 404), checklist target-size and dead-`#` fixes, and the dashboard error-state
  CLS fix. Signed-in `/` 100, `/payroll` 99, `/self` 91 (see the Lighthouse note below); CI green
  except Deploy (OIDC).
- `48fb505` migration bytes pinned for clean checkouts: `.gitattributes` marks
  `db/migrations/** -text`; 0026, 0035, 0037, 0038, 0053 were re-added with the exact raw bytes the
  applied ledger has (one CRLF line in the first four, all CRLF in 0053; 0070 already LF); a clean
  clone matches the local `schema_migrations` checksums byte-for-byte. No ledger or runner change.
- `9153202` every notification category now has a producer (migration `0071_notification_sweep.sql`
  adds `notification_sweep_tenants(date)`, the narrow cross-tenant tenant list the worker sweep
  needs; executable by `hrms_app` only). Dispatcher dedup key now includes the recipient so one
  event can fan out to several people without collapsing to the first (a retry still lands on the
  same row per person). `PAYROLL_READY_FOR_APPROVAL` fires when a run becomes COMPUTED, on the
  sync API path (`createRunSync`) and both worker finalize paths, to every `payroll.approve` holder
  except the preparer, from the run's blockers/warnings/entity/period/preparer; a notification
  failure is caught and never fails the computed run. `DECLARATION_WINDOW`: `open` accepts an
  optional `closesOn` (real date, not in the past; stored on the window and returned as
  `closesOn`), OPEN broadcasts to portal employees with a closing date only when one was recorded
  (otherwise "Your payroll team will tell you when it closes."), and the worker sweep sends one
  CLOSING reminder per employee when the recorded date is within seven days. `DOCUMENT_PENDING`:
  the worker sweep reminds each active/notice portal employee once per missing required document
  per ISO week (due date shown from joining date when recorded), and stops when the document is
  uploaded. Tests: `notifications.producers.integration.test.ts` (8) proves the approver fan-out,
  preparer exclusion, retry dedupe, replay dedupe, compute surviving a throwing dispatcher, worker
  path, past-date refusal, open without/with a date, CLOSING once within seven days, document
  reminders once per week and stopping after upload.
- `scope.ts` no longer reads employee/entity bindings out of the free-form `memberships.scopes`
  jsonb bag: a `{"employeeId": ...}` key switched the employee anchor (and therefore direct
  reports and self-path checks) and `{"entityIds": [...]}` / `{"entityId": ...}` /
  `{"entities": [...]}` widened payroll entity scope. Bindings now come only from the
  FK-guarded `memberships.employee_id` / `entity_id` columns, matching the self surface, which
  already refused to read `scopes`. `apps/api/test/access-scope.integration.test.ts` proves both
  directions (employee bound to A with `scopes.employeeId = B` still reads only A, gets 403 on B;
  entity bound to A with every scopes entity key pointing at B still lists only A's run). Both
  tests fail against the old `scope.ts` and pass against the fix.
- self document download: `GET /v1/self/documents/:id/download` reads one of the caller's own
  uploaded documents back through the API. `DocumentsService.download` takes the same
  `TENANT`/`EMPLOYEE` scope choice as `upload`; on the self surface the row lookup, the
  `DOWNLOADED` ledger event and the `documents.downloaded` audit row all run inside `withSelf`
  so RLS narrows `employee_documents` / `employee_document_events` to the caller's employee. A
  colleague's or another tenant's document answers 404 (same as a missing id) and writes no
  event; a session with no binding is 403, a malformed id 400. Headers match the admin download
  (attachment, nosniff, no-store, `x-hrms-verification`); the admin download now reads
  `verificationStatus` from the download row instead of issuing a second `get`. `/self/documents`
  shows a Download button on each UPLOADED row. `self-documents.integration.test.ts` (3 new
  tests) proves own-download bytes/headers/audit, colleague and cross-tenant 404 with no bytes
  or ledger rows, 403 and 400; the colleague test fails with 200 if the route is switched to the
  tenant transaction.
- the TDS ledger has a writer and carries YTD forward (migration
  `0072_tds_ledger_run_employee_unique.sql` adds a unique index on
  `(tenant_id, run_id, employee_id)`, applied locally only). `persistRunOutput` (API sync path) and
  the worker chunk loop both call the shared `writeTdsLedgerForResult` inside the same transaction
  as the run's lines and statements: one row per employee with a `TDS.monthly.*` line, `fy` from
  the period start (April-March), `taxable_paisa` = the TDS trace's annual projected taxable income,
  `tax_paisa` = the month's TDS line, `ytd_tax_paisa` = prior ledger YTD + this month, `detail` =
  monthly taxable salary after exemptions (the engine's annual-cap rule replayed against the same
  rule pack), PT deducted, `monthsElapsedBefore` and the YTD-before figures. The assembler now reads
  earlier periods of the same FY (joined to runs/periods, `VOIDED`/`SUPERSEDED` excluded, one figure
  per period - latest run wins) into `ytdTaxablePaise`/`ytdTdsPaise`/`ytdPtPaise` instead of
  hard-coded zero, so the annual projection stays flat and the instalment spreads the remaining tax
  over the months left. The Form 16 / 130 reader does the same per-period dedupe and excludes
  `VOIDED`/`SUPERSEDED` in the ledger path, the run fallback and the salary lookup.
  `tds-ledger.integration.test.ts` (5 tests) proves April's row figures, replay + DB unique-index
  refusal, May's snapshot carrying April's ledger YTD and paying the expected instalment, the worker
  path writing the same row and a re-claimed job adding nothing, and a recomputed April keeping one
  figure per period (latest run) in the certificate; the May and worker assertions fail against the
  old zero-YTD/worker-no-ledger behaviour.
- reminder sweep tolerates a tenant deleted mid-sweep: the global worker sweep can list a tenant
  and then find it gone when the outbox insert hits the tenant FK (another test file's cleanup, or
  an admin purge). `sweepNotificationReminders` now asks, inside that tenant's RLS context, whether
  the tenant still exists; only a confirmed absence is skipped and reported as `vanishedTenants`,
  every other failure is still counted and sent to `onError`. `notification-sweep-race.test.ts`
  (3 tests) covers vanished, still-present and normal dispatch.

**Lighthouse, re-measured signed in (23 Dec 2026).** The 22 Dec baseline had measured the
unauthenticated redirect shell: in dev mode Lighthouse had no localStorage identity, so every route
landed on `/login` (the report's `finalUrl` showed it). `tools/lighthouse-run.mjs` now seeds the dev
context into a throwaway Chrome profile through the DevTools protocol, runs Lighthouse against that
Chrome (`--port`, `--disable-storage-reset`), clears the HTTP cache between routes and records each
final URL. Signed-in measurement (demo tenant, 5 employees, one COMPUTED run): **`/` 100, `/payroll`
99, `/self` 91**; accessibility 100 and best-practices 100 everywhere; CLS <= 0.0004; script bytes
137,772 / 150,661 / 151,658 (budget 180,000). The run exposed and fixed:

- `/favicon.ico` was a 404 on every page (best-practices 96) -> `apps/web/src/app/icon.svg`.
- `/payroll` failed `target-size` (accessibility 96) on 16px-tall checklist "Resolve" links, four of
  which pointed at `#` -> links are at least 24px tall and, when no run exists, open the New payroll
  run dialog instead of a dead anchor.
- API-unreachable dashboard: the four-card summary grid collapsed into two short error banners (CLS
  0.236). The error state now keeps four cells (reserved-height error cell + "— Could not be read"
  cards), re-measured at CLS 0.0161; loading and data markup are unchanged, and the dashboard visual
  baselines still pass.

**Open, not code:** deploy needs the owner's AWS login (`aws sts get-caller-identity` fails with
expired credentials; CI `Deploy (OIDC)` still fails with no credentials); OIDC deploy role, alarm
subscriber, SMTP/SES vs S3 delivery path; optional migrations for leave decision notes and
notification preferences were never written (next free number is 0073 after
`0072_tds_ledger_run_employee_unique.sql`); migrations `0070`, `0071` and `0072` are applied
locally and still need applying to the production database with the next deploy. The migration
CRLF/checksum drift is closed (`48fb505`, `.gitattributes`; a clean clone matches the ledger
byte-for-byte and CI DB verify + fresh-migrate pass). The three notification product decisions are
settled and wired (`9153202`).

## 7g. The tax certificate as a deterministic PDF (23 Dec 2026)

The certificate (Form 16 before 1 April 2026, Form 130 after) was HTML-only. It now has a PDF
twin rendered from the same model by the new `@hrms/form16` package, a sibling of `@hrms/payslip`
and `@hrms/letters` (`packages/form16`: `model.ts` holds the model and `renderForm16Html`, `pdf.ts`
holds `renderForm16Pdf`). `apps/api/src/tds/form16.model.ts` re-exports the package so the API's
existing imports keep their path.

- **Byte-deterministic**: PDFKit, pinned creation date (`2020-01-01T00:00:00Z`), uncompressed
  streams, embedded Noto Sans (copied into `packages/form16/assets`, byte-identical to the
  payslip/letter copies). The same model renders the same bytes; the integration test downloads
  twice and compares.
- **Says what it is**: the first thing on the first page is the amber
  `UNVERIFIED - not a validated statutory document` banner with the model's note; the signature
  block prints the placeholder and the model's "NOT a digital signature" disclaimer; the footer
  repeats UNVERIFIED, the generated date and the tamper-evident digest when present. Every
  section, field row, claim row, quarterly row and the signature block asks for room and starts a
  new page when there is none, so a long declaration cannot lose its totals or signature.
- **No new arithmetic**: every figure is the model's (same paise formatting through
  `@hrms/money`); the renderer computes no rupee and invents no section.
- **Routes**: `GET /v1/self/tds-form16/download` and
  `GET /v1/employees/:employeeId/tds-form16/download` accept `?format=pdf` (`application/pdf`,
  `form-130_2026-27_<code>.pdf`, same attachment/nosniff/no-store/verification/signature
  headers); the default stays HTML so existing links are unchanged, and an unknown format is 400.
- **Screens**: both `Form16Card` (`/self/tax`) and `EmployerForm16Card` (employee TDS) offer
  `HTML` and `Download PDF`.
- **Wiring**: `Dockerfile` copies `packages/form16/package.json` in both stages, includes
  `--workspace=@hrms/form16` in both `npm ci` runs, aliases `@hrms/form16` in both esbuild
  bundles, and copies the package assets next to the bundle; `package-lock.json` has the new
  workspace link.
- **Verification**: `packages/form16/test/form16-pdf.test.ts` (6 tests: same bytes and `%PDF-`,
  UNVERIFIED first + signature placeholder wording + never "digitally signed", both parts and all
  figures to the paisa, no-declaration note, 60-claim pagination keeps the last claim/totals/
  signature, file names + `safeFileName`); `tds-declaration-window.integration.test.ts` gained 2
  tests (14 total): self PDF 200 with headers, figures and a byte-identical second download;
  employer PDF 200 and unknown `format` 400 on both routes.
  `apps/api/test/unit/form16-document.test.ts` (HTML rules) passes through the re-export.
  `npm run typecheck`, `npm run typecheck:web`, `lint:tenancy` (0 errors, 2 pre-existing warnings),
  `db:lint` (0 new findings) clean. No migration was added; next free number remains 0073.
- **Still open**: the PDF layout is our own, not the Income Tax Department's statutory template,
  and no FVU validation has been run - both renderings say so. SME sign-off and a real statutory
  template remain.

## 7h. Full-and-final settlement: notice period master + recorded terminal dues (23 Dec 2026)

The engine could already pay leave encashment and notice pay on a settlement run, but nothing
supplied the days, so every FULL_AND_FINAL run warned `LEAVE_ENCASHMENT_DATA_MISSING` /
`NOTICE_PAY_DATA_MISSING` and paid neither. Migration `0073_employee_notice_period.sql` adds a
nullable `employees.notice_period_days` (whole days 0–365; check `>= 0`) as master data - it is
**never** used to auto-pay notice; the payout is a recorded decision on the run.

- **Settlement requests** (`POST /v1/payroll/runs`): settlement kinds (`/settle|final|fnf/i`) must
  carry explicit `employeeIds` (never the whole payroll). `settlementInputs` is only accepted on
  a settlement run, rejects duplicates, unknown/out-of-run employees, non-uuid ids and day
  quantities that are non-finite, outside 0–1000 or have more than 2 decimals. The request hash
  includes the normalised decisions + `runKind`, so a replay returns the same run and a changed
  decision computes a different run. Manifest and queue payload carry `runKind` + `settlementInputs`.
- **Leave encashment**: derived from the append-only `leave_ledger` for encashable `leave_types`:
  rows on/before `LEAST(periodEnd, COALESCE(date_of_exit, periodEnd))` plus post-exit
  `ENCASHMENT` rows on/before `periodEnd` (already-paid days are not paid twice); negative/zero
  balance pays 0; an explicit `leaveEncashmentDays` override wins.
- **Notice pay**: paid only from `settlementInputs[].noticePayDays` (numeric). `0` suppresses the
  warning and pays nothing; omitted/null leaves the engine warning in place.
- **Worker**: reads `run_kind` from the run and threads `runKind` + `settlementInputs` through
  assemble/ComputeInput/manifest, so async and sync runs agree.
- **UI**: employee form/detail show and edit the contractual notice period; the payroll page has a
  settlement picker (kind, named employees, notice-pay / encashment days) and the run page shows
  the settlement decisions beside the computed lines.
- **Verification**: `apps/api/test/fnf-settlement.integration.test.ts` (11 tests over HTTP +
  worker + Postgres: master field validation and read/list, named-employee + settlementInputs
  guards, ledger-derived encashment with non-encashable and post-exit rows, override precedence,
  notice 0 vs missing, request-hash replay/change, worker snapshot/payslips). The test raises the
  tenant's `payroll_run` rate-limit bucket in `beforeAll` (the production default of 10 POSTs/min
  would otherwise mask the behaviour). `npm run typecheck`, `typecheck:web`, `typecheck:e2e`,
  `db:lint` (0 new findings; the int column finding is baselined), `lint:tenancy` clean.
  Migration 0073 applied locally; next free number is 0074.
- **Still open**: migration 0073 (and 0070–0072) need applying to prod with the next deploy;
  settlement decisions are operator-entered per run; no exit-workflow automation.

## 8. Files worth knowing

| Path | What it is |
|---|---|
| `README.md` | front door: what it does, how to run, honest gaps |
| `docs/DELIVERY-PLAN.md` | 5 phases and their exit gates |
| `docs/RUNBOOKS.md` | the four runbooks the brief asks for: incident, payroll resumption, rule-pack rollback, tenant onboarding - written against commands that exist |
| `docs/RPO-RTO.md` | what the recovery promise actually is: the PITR window is one day on the free tier, and what that means |
| `docs/OSS-TESTING-TOOLCHAIN.md` | the researched OSS testing toolchain, and the top of its shortlist as implemented |
| `docs/SUPPORT-OWNERSHIP.md` | who answers when an alarm fires, the month-end rules, and the three-level escalation ladder |
| `docs/RPO-RTO.md` | what is promised, what is measured, and the one number that is still a target |
| `docs/ALGORITHMS.md` | every statutory rule with its source and confidence |
| `docs/architecture/API-CONTRACT.md` | the frozen API contract (agents built against it) |
| `docs/architecture/ECOSYSTEM-DESIGN.md` + `EVENT-CONTRACTS.md` + `adr/` | system design, event schemas, ADR-006…013 |
| `docs/compliance/FILE-FORMAT-VALIDATION.md` | what matches the official formats and what does not |
| `docs/research/COMPETITIVE-REVERSE-ENGINEERING.md` | five India-statutory competitors reverse-engineered from public pages and public GitHub, every claim tied to a fetched URL |
| `docs/research/BEST-OF-SYNTHESIS.md` | the ranked adoption list and the exact integration plan for the top five |
| `docs/research/WORTH-IT-ASSESSMENT.md` | buy-vs-run economics, re-verified against the live vendor pages, and the HYBRID verdict |
| `docs/architecture/adr/ADR-015-competitive-adoption-and-scope.md` | what we copy, what we defer, and what we refuse to build |
| `db/README.md` | database rules (RLS, append-only, tenancy) |
| `db/scripts/` | migrate, verify-rls, seed-demo, local-pg, dev-bootstrap, restore-drill |
| `infra/scripts/bootstrap-backend.{sh,ps1}` | the ONE-TIME creation of the remote state bucket and the lock table, and the backend file |
| `apps/web/e2e/` | the 26 browser journeys (19 spec files): auth, employees, salary, attendance, import, devices, payroll, payslip, setup, audit, pre-flight, compliance, reconciliation, self-service, the manager, the tenant admin, the onboarding kit, accessibility, and one that opens EVERY screen and fails if any of them crashes |
| `tests/load/` | the 300-user harness and its artifacts |

## 9. Known caveats (so nobody is surprised)

- The bank file layouts are self-consistent but **unverified against the banks' templates** —
  treat a wrong bank file as a money-movement incident. Do not pay anyone with them yet.
- The `.next/` build cache was tracked by git and has been untracked; `.gitignore` now excludes it.
- `apps/api/test/api.integration.test.ts` and `api.flow.test.ts` need the local Docker Postgres.
- Docker Desktop needs `HypervisorPlatform` (Windows feature) — enabled on this machine, needs a
  reboot to take effect on others.
- The DB container is on **55432** because a native Postgres owns 5432.
- Subagents used OpenCode's free models (`beam-contributor`, `subq-savant-1.4-free`,
  `iceman-contributor-free`); DeepSeek's "free" tier needs a $5 top-up and was not used.

## 10. Rigorous multi-agent + OSS verification pass (2026-12-25)

Multi-lane testing using isolated subagents (Kimi on `fast-check` pure properties; `beam-contributor` cost-0 on DB integration; `iceman-contributor-free` cost-0 on Playwright role journeys) plus OSS tools (`fast-check` v5, `vitest`, Playwright Chromium, `squawk`, `semgrep`, `gitleaks`, `npm audit`). Every lane output was re-run and verified by the lead before staging. Production RDS was never touched by integration or Playwright runs.

Verified results:
- **New `fast-check` properties (`packages/payroll-engine/test/property/rigorous-*.property.test.ts`):** 31 properties (`numRuns` 150–500) + 2 deterministic ADR-022/boundary tests = 33 new tests. Cover `period_key` uniqueness/contiguity across anchor clamping, mid-month cycle transitions and `payrollStartDate` floors; exact `bigint` rational oracles for all 6 rounding modes, rupee/₹10 rounding, `paiseToRupeeString`/`formatINR` round-trips, 50% statutory wage add-back reconciliation, arrears net-delta exact reproduction, LOP/service-window factor bounds and period credit proration.
- **Full fast-check suite:** `npm run test:property:fastcheck` -> **7 files, 81/81 passed** (48 pre-existing + 33 new). Adversarial OSS suite `tests/adversarial` -> **2 files, 26/26 passed**.
- **Finding B fixed (test-harness integrity, `fast-check` v5):** `fc.assert()` in installed `fast-check@5` returns a Promise. 50 `fc.assert` calls across 5 existing files (`money.property.test.ts`, `statutory.property.test.ts`, `invariants.test.ts`, `lop-ot.property.test.ts`, `money-boundaries.adversarial.test.ts`) were called un-awaited inside non-async `it` blocks, risking Vitest unhandled rejections instead of failing their own `it`. Converted all 50 to `async`/`await` (verified 0 un-awaited `fc.assert` remaining repo-wide); all 81 property and 26 adversarial tests still pass when truly awaited.
- **Finding A fixed (real product bug, red -> green):** on tenants without `payroll_cycles` rows (legacy `tenants.payroll_calendar` fallback), a first `ANCHOR_DAY` window whose `payrollStartDate` floor rolled `periodStart` into the next calendar month (e.g. anchor 20 Nov frame `2026-11-20..2026-12-19` with floor `2026-12-05` -> shortened `2026-12-05..2026-12-19`) was emitted by `expectedPeriodRange` yet **rejected with HTTP 400 by `periodProblem`** (`apps/api/src/payroll/payroll-calendar.ts`), which recomputed the frame from `requested.periodStart`'s month (December) instead of matching the shifted window. Reproduced red on local Postgres + Nest HTTP (`400` -> expected `201`), fixed `periodProblem` to match exact `(periodStart, periodEnd)` against current and preceding month frame candidates while keeping the `periodEnd < payrollStartDate` floor refusal intact. Regression test in `payroll-calendar.integration.test.ts` (isolated `it_calendar_floor_` tenant so the 10/min per-tenant+user `payroll_run` limiter is untouched, `purge_tenant` verified 0 leftovers). Post-fix: **7/7 passed**; full `npm run test:property:fastcheck` **81/81 passed**.
- **Lane B DB integration (`apps/api/test/rigorous-rbac-tenancy-idempotency.integration.test.ts`):** **15/15 passed** on lead re-run (revoked/replay/oversize invite refusals, RBAC role combinations, cross-tenant isolation, idempotency key replay/conflict, `it_rig_` cleanup = 0 leftover tenants).
- **Lane C Playwright (`apps/web/e2e/rigorous-role-journeys.spec.ts`):** **3/3 passed in Chromium** — `hr.view` invite POST refused `403 Missing role(s): hr.write`; empty/>200 batch client-side guards and fill-from-page produce **0** `POST /invites` requests; `/setup/employee-code` invalid pattern refused and valid pattern persisted.
- **Playwright execution environment (Fargate isolated, loopback Postgres sidecar):** because laptop free RAM is ~0.8 GB, heavy `AUTH_MODE=dev` Chromium runs executed on an ephemeral Fargate task (2 vCPU / 6 GB, private `postgres:17-alpine` sidecar at `127.0.0.1` never touching RDS, `migrate.mjs` + `ensure-app-role.mjs` + `verify-rls.mjs` first). Each run passed **`verify-rls` 274 checks / 0 failures** on its loopback DB. Combined passing Playwright set across batches: **13 tests in 7 spec files** (`rigorous-role-journeys` 3, `auth` 3, `employee-code-policy` 2, `employee-onboarding-tools-ui` 2, `employee-bulk-invite-newline` 1, `dashboard-pending-approvals` 1, `pages` every-screen smoke 1). Temporary Fargate task definitions, test-only ECR tags (`pg17-e2e-*`, `node22-slim-e2e-*`, `pw-runner-*`) and temporary S3 tarballs cleaned up afterwards (`v1-*` and `db-tools-*` untouched).
- **Security hygiene & headers:** `npm audit --omit=dev` -> **0 vulnerabilities**. Live security probes confirmed `Secure`/`HttpOnly`/`SameSite=Lax` session cookies, WAF `403` on `<script>` query, no open redirect, no stack trace leakage, valid TLS 1.2/1.3; probes found missing baseline response headers, so `apps/web/next.config.mjs` adds `Strict-Transport-Security: max-age=31536000; includeSubDomains`, `X-Content-Type-Options: nosniff`, `X-Frame-Options: SAMEORIGIN`, `Referrer-Policy: strict-origin-when-cross-origin` on `/:path*` (CSP intentionally deferred until nonces are wired). Static pre-commit gates verified green: `typecheck`, `typecheck:web`, `typecheck:e2e`, `db:lint`, `lint:secrets`, `lint:tenancy` (all exit 0).

### Live deployment of this pass (verified 2026-12-25)
- Commit `746357a` pushed to `main`: CI run `51787631935` **15/15 jobs `success`** (`Property tests (fast-check)` with the 33 new properties + awaited assertions, `Browser journeys (Playwright)` with `rigorous-role-journeys.spec.ts`, `DB verify` with app-role API tests, container scans, tenancy/secrets/squawk/semgrep, and both `Deploy (OIDC)` image builds).
- Server-side ECR retag of the exact CI-built digests to immutable `v1-20261225-746357a` (zero local Docker build): `hrms-prod-api` digest `sha256:d5d22212a04a9532c5962aa13041c321bc07641a6f3edb2ab971aa9cfe690d26`, `hrms-prod-web` digest `sha256:0500bef12d08e4cf2e4f4ecd88c8da53618b2b42f87ac60e167a4db3ba8243ac`.
- Targeted Terraform apply from a clean detached worktree at `746357a` (`aws_ecs_task_definition.{api,web}` + `aws_ecs_service.{api,web}` only, saved-plan resource guard): **`api` task def `:27` and `web` task def `:27` live**, `running=1/1`, `deployments=1` (old tasks drained), `VIRUS_SCAN_REQUIRED=true` on `api`, and running container `imageDigest`s match the CI digests byte-for-byte. `worker` (`:24`, `v1-20261224-6d17851`), `pgbouncer` and `clamav` intentionally untouched (`1/1`). Note: shared `prod.tfvars` `image_tag` is now `v1-20261225-746357a` while running `worker` remains on `v1-20261224-6d17851` (expected targeted-roll state — a future untargeted plan shows that `worker` image diff only); `db_tools_image_tag` unchanged; `TFVARS_PROD_B64` GitHub secret synced via stdin.
- `tools/deployed-check.mjs --host d2fra7jilxrhj8.cloudfront.net`: **40/40 checks passed** (exit 0), with `api /health` reporting fresh `uptimeSeconds: 84` on the new tasks.
- Live `live-security-probes.mjs` re-run: **all 4 headers now live on `/login`, `/` and `/about`** — `Strict-Transport-Security: max-age=31536000; includeSubDomains`, `X-Content-Type-Options: nosniff`, `X-Frame-Options: SAMEORIGIN`, `Referrer-Policy: strict-origin-when-cross-origin` — plus `Secure`/`HttpOnly`/`SameSite=Lax` cookie flags, no external open redirect, XSS `<script>` refused `403`, no stack-trace leaks on 401/404, TLS 1.2 and 1.3 authorized and TLS 1.1 refused.
- Cleanup verified: ephemeral Fargate runner task definitions `:1`/`:2` deregistered (0 running tasks), test-only ECR tags (`pg17-e2e-*`, `node22-slim-e2e-*`) deleted (`v1-*` and `db-tools-*` untouched), S3 `documents/e2e-runner-src/` and `documents/e2e-artifacts/` cleared, deploy worktree removed.

## 11. Real-workbook-structured synthetic E2E + `0092` payroll_lines negative-residual bug (2026-12-25)

Owner supplied 12 real workbooks from Downloads. Read ONLY from `REAL_DATA_DIR` (`C:\Users\ojaswa\Downloads`), never copied; reports/fixtures carry headers, canonical field names, aggregate counts, public rule-pack notes and `workbook :: sheet :: Excel row` references only.

Structural profile (aggregate/metadata only):
- `Employee's onboarding.xlsx` is a blank 16-column template (instruction rows only, 0 data rows); `Salary Structure*.xlsx` are three identical blank 21-column salary input templates (`Emp_Code`, `Basic + DA`, `HRA`, `Mobile`, `TA`, `Washing Allowance`, `Statutory_ Bonus`, `Gross`, ..., `CTC`). Product has dedicated HTTP importers for both: `/v1/employee-imports` and `/v1/salary-imports` (`apps/api/src/salary-imports/`).
- `Eligibility Registers.xlsx` holds 311 rows (308 `EMPLOYEE` + 3 `APPRENTICE`); seven payroll workbooks hold 201 rows across DL (95), WB (96), HR (4), UP (2), JH (3), TN (1).

Real-data OSS & convention harnesses re-run on current code:
- Python `pytest tests/real-data -q` (`pandera` + `hypothesis`): **8 passed** (exit 0). `harness.py`: 6 accounting identities + 7 proration identities + PF formula all hold **201/201**; 3 ESIC deviations (`Core- final` rows 9, 11 and `UH` row 6), 4 codeless rows (`Core- final` rows 8–11), 2 `P_Days > M_Days` rows (`UH-DL` rows 53 and 64, `P_Days=31`/`M_Days=30`), 10 UH Delhi summary mismatches across 5 Excel rows (11, 13, 14, 75, 80), 2 non-numeric text LWF cells (`05-PR JH` sheet `JH` rows 3, 4).
- `node --import tsx tests/real-data/reconcile-conventions.mts`: exit 0, **201/201 computed, 0 refused**, `UNEXPLAINED: 0` in both passes (overlay ON 302 differences = 4 `DATA` + 298 `RULE`; statutory house policy OFF overlay 524 = 4 `DATA` + 520 `RULE` incl. 88 rounding differences; all net accounting identities 201/201).
- Full API suite `npx vitest run apps/api/test apps/api/src --maxWorkers=2` on isolated Fargate loopback `postgres:17-alpine` (production RDS untouched): **147/147 test files passed, 1137/1137 tests passed** (57.32s, exit 0), preceded by `migrate.mjs` + `ensure-app-role.mjs` + `verify-rls.mjs` (`274 checks, 0 failure(s)`). Temporary Fargate TDs, `apitest-*` ECR tags and S3 temp tarballs cleaned up (verified 0 remaining).

Real product bug caught by real-shaped synthetic pipeline (red -> green):
- **Symptom (red on local Postgres + HTTP):** `POST /v1/payroll/runs?sync=true` on 24 synthetic employees with 6 fixed components (from the real `Salary Structure.xlsx` component columns, none marked `balancing`) and `FIXED_DIVISOR 30` LOP returned **HTTP 400 `DB_23514`** (`payroll_lines_amount_paisa_check` check violation).
- **Root cause:** `packages/payroll-engine/src/compute.ts` emits proration rounding residual `ROUNDING_ADJUSTMENT` with `kind: 'EARNING'` because it is real pay (included in `grossPaise` and `tdsTaxablePaise`, unlike `INFORMATIONAL` `LOP_IMPACT`). Migration `0005` (`4de73a2`) assumed negative residuals were informational and wrote `CHECK (amount_paisa >= 0 OR kind = 'INFO')`. When proration rounding residual is negative and no `balancing` component absorbs it, `ROUNDING_ADJUSTMENT` has negative `amount_paisa` with `kind = 'EARNING'`, violating 0005 (both sync `persist.ts` and async `worker/main.ts` insert paths). No prior API integration test referenced `ROUNDING_ADJUSTMENT` (pure engine unit tests don't touch DB), so it stayed latent.
- **Fix (expand-only):** `db/migrations/0092_payroll_lines_rounding_adjustment_signed.sql` relaxes the check to `CHECK (amount_paisa >= 0 OR kind = 'INFO' OR component_code = 'ROUNDING_ADJUSTMENT')` using `lock_timeout = '3s'` + `ADD CONSTRAINT ... NOT VALID` + `VALIDATE CONSTRAINT` (SHARE UPDATE EXCLUSIVE — no read/write blocking, atomic in `migrate.mjs` transaction). Ordinary money lines stay strictly non-negative; `kind = 'EARNING'` kept so register columns, per-day rates and `getRun` lines stay consistent with `statements.result`. Squawk baseline diff adds **only** `0092` (`+6/-0` lines, 0 prior entries deleted); `npm run db:lint` -> **no new findings** (exit 0).
- **Local migration result:** 88 migrations applied; `verify-rls.mjs` **274 checks, 0 failures**.

New synthetic-from-real flagship suite `apps/api/test/realshape-synthetic-e2e.integration.test.ts` (15 chained HTTP + DB tests, 100% synthetic data, `it_realshape_` tenants purged in `afterAll` with 0 remaining):
- Covers admin user binding/RBAC/feature flags, employee master CRUD, onboarding template workbook preview/resolve (`SKIP`)/idempotent commit/replay, `AADHAAR_LENGTH`/`PAN_FORMAT`/`IFSC_INVALID` (RBI directory-backed IFSC validation — synthetic non-directory IFSC refused `IFSC_INVALID`)/`CODE_MISSING` reason checks, full Aadhaar/UAN/PAN never stored in clear in `employee_import_rows` or `employees`, credential `Password` column marker never stored, `rows.xlsx`/`rejected.xlsx` parsed.
- NAPS/NATS codeless rows refused `CODE_MISSING_APPRENTICE` vs coded apprentice rows committed with `APPRENTICE` employment type.
- Exact 21-column `Salary Structure` import -> `employee_salary_versions.components.monthly` exact paise + `validFrom` required (400 without) + fresh-preview `UNCHANGED` after commit.
- Bank account add/approve maker-checker masked; manual PT overrides refuse missing reason with 400 and compute exact manual PT paise in payroll.
- Leave create/accrual/request/approve -> `PAID_LEAVE` in `attendance_days` (over-balance 400); wide attendance `Attendence` matrix import writes exact `ABSENT` days and reports summary mismatch + unknown `ZZ` letter without silently marking `PRESENT`.
- Payroll cycles/`period_key` transition generation on isolated tenant B (two windows sharing month 2027-01 with distinct `period_key`s); payroll preview & `?sync=true` compute, statement `gross - employeeDeductions = net`, sum of `kind='EARNING'` `payroll_lines` equals `gross`, **negative `ROUNDING_ADJUSTMENT` rows persisted (count >= 1)** post-`0092`, LOP factor `28/30`, incentive one-time + `incentiveGrossUpRate` gross-up line; 0 emails sent/delivered (`notifications` provider unset).
- Maker-checker (early lock 400, self-approve 400, `hr.view` compute 403, unacknowledged warnings 400 when present) -> approve -> lock -> `audit/verify` `ok: true`.
- Parsed exports cross-footed: `register.xlsx` (`Total` row + every employee row earning columns = gross, deduction columns = deductions, gross - deductions = net), `register.csv`, `register.pdf` (`x-hrms-run-locked`), payslip PDF decrypted with `derivePayslipPassword` + `readEncryptedPdfText` equal across downloads (random IV by design), payslip ZIP entry count, `/per-day`, all 6 statutory exports carrying `verification.status === 'UNVERIFIED'` (ECR no ciphertext), bank file completeness refusal `400` when 12 of 24 employees lack bank accounts then 24-line CSV `fileContent` cross-footed to `expNet` and masked `lines`, bank `/send` blocked before bank layout confirmation.
- Reconciliation identical CSV `0` differences, tampered component exact difference with hash-changing classification; run variance; arrears `diffPayrollResults` + `arrearsToOneTimeEntries` net reproduction on persisted DB results.
- Documents missing report CSV/XLSX/PDF, Aadhaar Act s.29(3) consent gate (no consent refused, wrong-purpose `'marketing'` consent refused, `EMPLOYEE_DOCUMENT_COLLECTION` consent succeeds with masked result), verification `NOT_VERIFIED` without provider, download byte equality, self-principal isolation; DPDP notice -> consent -> erasure keeping statutory payroll records, reports (with required `from`/`to` on `joiners-leavers`), compliance calendar/summary, TDS declaration read, final audit chain `ok: true`.
- Verified locally with migration `0092`: **15/15 tests passed (exit 0)** and `npm run typecheck` (`tsc -b`) **exit 0**. Temporary Fargate API-suite `apitest-*` resources deregistered/cleaned.

Owner human and external execution runbook (SES, parallel payroll, bank/EPFO/ESIC/FVU validation, SME decisions, HR document report, Aadhaar counsel): see `docs/OWNER-EXECUTION-GUIDE.md` (verified UI routes).

### Production verification of `0092` and live synthetic replay (2026-12-25)
- Committed as `c65e6cc` (`fb628ff` history-rewritten via explicit lease before CI to replace a docs phrase that tripped gitleaks `generic-api-key`; local post-push `lint:secrets` history=0, staged=0). GitHub CI run `51801049102` on `c65e6cc`: **15/15 jobs `completed/success`** (`DB verify` with fresh 88-migration DB incl. `realshape-synthetic-e2e.integration.test.ts`, `Migration lint (squawk)`, `Tenancy + secret gates`, `Property tests (fast-check)`, `Browser journeys (Playwright)`, all container builds/scans, and both `Deploy (OIDC)` pushes). `git diff 746357a..c65e6cc -- apps/api/src packages apps/web/src` is empty (running `api:27` and `web:27` run identical application source to `c65e6cc`).
- `aws_ecs_task_definition.db_tools` updated alone via targeted Terraform apply to `:22` (`db-tools-20261225-mig0092`, digest `sha256:c6f4e0d19b8b8cf2da6981681c1cf2d339a187368d88a528f428011d6aaaf3c7`) built from `db/Dockerfile`; `prod.tfvars` `db_tools_image_tag` and GitHub `TFVARS_PROD_B64` synced. Zero services touched.
- Pre-migration read-only prod RDS probe: `migrations=87`, `tenants=1`, `employees=6`. Production `node db/scripts/migrate.mjs` via `run-db-task.ps1` (`db-tools:22`): `applying 0092 ... ok, applied 1 migration(s)` (exit 0). Post-migration probe: `migrations=88`, constraint `CHECK (amount_paisa >= 0 OR kind = 'INFO' OR component_code = 'ROUNDING_ADJUSTMENT')`, `tenants=1`, `employees=6` unchanged. Rolled-back `verify-rls.mjs` on prod RDS: **274 checks, 0 failure(s)** (rollback left no verification tenants behind).
- Live CloudFront (`https://d2fra7jilxrhj8.cloudfront.net`) real-shaped 100%-synthetic E2E (executed from a temporary VPC Fargate task using live `api` task-def env/secrets, temporary `it_realshape_live_*` tenant, zero S3 document uploads, no `/release`, no `bank_payment` flag change):
  - Onboarding workbook preview `create: 8, rejected: 2`, commit 8/8 created; all 8 full synthetic Aadhaars verified absent in clear from `employees` rows under prod encryption; `rows.xlsx` export `PK`.
  - 21-column Salary Structure import committed and `employee_salary_versions.components.monthly` verified to exact paise for all 8.
  - Bank accounts maker–checker approved; wide attendance matrix imported `rowsImported: 8`.
  - Payroll `?sync=true` compute `COMPUTED` on 8 employees; all statement `gross - deductions = net`; early lock `400`, creator self-approve `400`, second session approve & lock `201`.
  - Exports on live: `register.xlsx` locked header `true`, parsed `Net pay` `Total` row equals SQL `sum(net_paisa)` to the paisa; `register.pdf` `%PDF`; payslip PDF `%PDF`; payslip archive ZIP `PK`; `ecr` and `esi` carry `UNVERIFIED`; partial bank file (4 of 8 with bank accounts) refused `400` (`no ACTIVE primary bank account`), then full 8-account bank file generated with 8 lines and `controlTotalPaise == sum(lines) == sum(net_paisa)`; bank `/send` blocked before bank layout confirmed (`400`/`403`).
  - Cleanup in `finally`: `purge_tenant` left `leftTenantRows: 0`, `leftEmployeeRows: 0`, global `postTenants: 1` and `postEmployees: 6` (baseline `1` and `6` exact); S3 `_ops-tmp` script/input objects deleted.
- `tools/deployed-check.mjs --host d2fra7jilxrhj8.cloudfront.net` after prod `0092` and live E2E: **40/40 checks passed** (exit 0), reporting **88 migrations**, 87 tables, all services `1/1`.


## 12. OSS public-data fuzz, Stryker mutation testing, GitHub traffic tools & mass-traffic sustainability; hrlance brand and hrlance.in cutover kit (25 Dec 2026)

### Scope and safety isolation
- Every load, Schemathesis, Hypothesis, corpus replay, Playwright, and Stryker run executed on **isolated Fargate tasks with loopback Postgres sidecars and NO taskRoleArn** (zero AWS credentials inside test containers), plus zero-ingress temporary security groups on fuzz/browser/Stryker tasks. Production RDS and ALB were never mass-loaded or fuzzed. Owner data stayed untouched (`tenants=1`, `employees=6` verified earlier; `deployed-check.mjs` **40/40 passed** on CloudFront during the run). Public corpora were downloaded to temp outside the repository with SHA-256 manifests and never committed raw; committed tests are offline/self-contained (public-corpus test paths are env-gated).
- Subagent model compliance: new subagent lanes G (k6/autocannon), H (Hypothesis/Pandera + Schemathesis), I (Stryker config + DTO property tests), M (money.ts surgical tests) and N (money core surgical tests) all used verified free model `opencode/deepseek-v4.1-flash-free` (`input=0, output=0` cost). Lanes D/E/F started before that instruction finished on their prior models and all their files were lead re-verified.

### Downloaded public corpora (temp outside repo, SHA-256 verified)
- 74 public dataset files (manifest-verified on disk and in Fargate corpus replay, **74/74 SHA-256 matched**, 1,279,332 bytes): IBM public HR attrition CSV (1,470 rows), RandomUser 200 fictional users JSON, `datasets/country-codes`, 22 `jmcnamara/XlsxWriter` `.xlsx` files, 22 `wireservice/csvkit` CSVs, 5 time-series CSVs, 22 `mathiasbynens/small` tiny binary files (PDF/PNG/JPG/GIF/SVG/XML/HTML/ZIP/JSON).
- 12 GitHub `SecLists` fuzzing/security payload files (**2,838 non-empty payload lines**), SHA-256 manifest verified: `Generic-SQLi.txt`, `login_bypass.txt`, Big List of Naughty Strings (627), `JSON.Fuzzing.txt`, HTML5sec & URI XSS, XXE, LDAP, SSTI, format-string, Unix command attacks, metacharacters.

### OSS fuzzing and property results (isolated Fargate loopback, `FUZZ_PASS=true`)
- **Schemathesis 4.36.5** (28 DB-only OpenAPI operations, 3 role passes `hr`, `payroll`, `all`, `--max-examples 15`, `not_a_server_error`):
  - Pass 3 (with data-validation fixes below): `hr` **399/399**, `payroll` **399/399**, `all` **399/399** (**1,197/1,197 generated cases passed**, `statusCodesFound: []` = zero 5xx), runner exit 0. Plus **150 custom adversarial HTTP requests** (deep JSON, 100 KB strings, NUL unicode, SQLi, malformed dates, non-zip garbage `.xlsx`): **failureCount = 0** (histogram `{200:6, 201:49, 400:79, 404:4, 409:12}`).
- **Python Hypothesis 6.177.1 + Pandera 0.37.1** (4 HTTP suites, 60 examples each = **240/240 HTTP examples passed**, 0 counterexamples, exit 0): onboarding row conservation & reason honesty + idempotent re-commit, salary exact BigInt paise oracle (Indian-comma strings; negative paise never accepted), wide attendance exact letters/summaries, payroll preview `gross - deductions = net` across randomized schema-valid `readPolicyPatch` policies.
- **Public corpus E2E replay** (all checks `pass: true` on Fargate):
  - 29 public CSVs (**11,764 data rows**) parsed cleanly in-process and fed as `.xlsx` over HTTP: **29 x HTTP 400, zero 5xx**. 22 public XlsxWriter workbooks: all 22 read cleanly by `readSheetContents`, all 44 HTTP submissions cleanly refused 400 (non-template workbooks), zero 5xx. 22 tiny binary files as `.xlsx` bodies to both import endpoints: **44 x HTTP 400, zero 5xx**.
  - **IBM HR 1,470 public rows** mapped into real template workbooks and imported via HTTP preview + commit in 5 batches: row conservation exact in every batch, commit `created + failed == create`, **total SQL employee delta 1,395 == sum of committed created 1,395** (75 deliberately dirty rows rejected with reasons), fresh-key re-commit `alreadyCommitted: true` with **zero extra employees**.
  - **RandomUser 200 users -> salary import**: 50/50 exact paise strings in preview with Indian grouping and **50/50 exact paise strings in `employee_salary_versions`** after commit (`create: 18, update: 32` preview mix).
  - **SecLists 12-file fuzz**: 278 SQLi/naughty strings in `GET /v1/employees?search=` (parameterized ILIKE) -> **278 x HTTP 200, zero SQL errors**. 278 strings in `POST /v1/employees` `fullName` -> **276 x 201 + 2 x 400 (zero 5xx)** and **276/276 accepted strings round-tripped into Postgres byte-for-byte**. `tenants` count unchanged (1 -> 1), global `employees` delta 276 == `body201`. `GET /v1/audit/verify` after all imports: **200 `{ ok: true, checked: 280 }`**.
- **Binary document vault magic-byte test** (`apps/api/test/public-binary-corpus-documents.integration.test.ts`, local DB + `FakeObjectStore`): 22 public tiny files x 4 filename/MIME disguises = **88 HTTP uploads** all matched exact `sniffContentType` oracle (2/2 tests pass). Refused uploads wrote **zero DB rows and zero stored objects**; accepted objects matched uploaded bytes byte-identically with honest `NOT_VERIFIED` and non-`CLEAN` virus status; `hr.view`-only upload refused 403; verification without provider stayed `NOT_VERIFIED`.
- **fast-check property tests**: new pure property files from Lanes D (30 properties: dates/money/identifiers/cellToString and payroll-calendar triple), E (CSV/workbook fuzz + formula neutralization fuzz, strengthened with `__proto__` round-trip property), I (15 DTO/validation/`readPolicyPatch` properties including prototype-pollution checks). Verified in lead runs: 98/98 across the 10-file pure property/unit bundle and **81/81** on `test:property:fastcheck`.

### StrykerJS 10.2.0 mutation testing on Fargate (`vitest` runner, `ignoreStatic: true`, focused `testFiles`, relative-import tests so sandbox-mutated code is hit)
- `packages/importers/src/money.ts`: baseline **86.49%** (160 killed, 22 survived, 3 NoCoverage) -> after DeepSeek subagent Lane M's 18 surgical tests (**`packages/importers/test/money-cell-mutation-kill.test.ts`**, 18 new tests, 45/45 with existing money-cell tests): **96.22% official score** (202 mutants, **178 killed**, **4 survived**, 3 NoCoverage, 0 timeout, 17 static ignored).
  - The 4 remaining survivors are **exactly** the 4 mutants Lane M proved behaviorally equivalent: `id 1` (line 20 redundant trailing `.trim()` after stripping `[\s,]`), `id 151` and `id 153` (line 136 `cleaned === ''` branch returns the same `MONEY_FORMAT` result as the line 145 fallthrough), and `id 175` (line 158 `.trim()` inside `stripDecorations` when sole caller already passes `raw.trim()`).
  - The 3 NoCoverage string literals (`id 21` line 24, `id 29` line 25, `id 196` line 173) are defensive `'0'`/`''` fallback defaults on `whole`/`fraction` where regex `(\d+)` already guarantees non-empty digits. Not hidden with ignore comments; reported as measured.
- `packages/money/src/index.ts`: initial `vitest.related` run reported false 0% because `money.test.ts` imports `@hrms/money` via workspace symlink resolving outside sandbox. Re-run in a self-referencing standalone package project (package `exports` self-resolution inside sandbox) gave a true baseline **64.29%** (89 killed, 22 survived, 28 NoCoverage). After DeepSeek subagent Lane N's 14 surgical tests (**`packages/money/test/money-mutation-kill.test.ts`**, relative `../src/index.js` import, lead-verified 32/32 passing with all `packages/money/test`): **99.29% official score / 98.57% killed-only** (**138 killed**, **1 timeout**, **0 NoCoverage**, 2 static ignored, **1 survivor**) — the single survivor is `id 35` (line 72 redundant `.trim()` after `/[₹,\s]/g`), also proved equivalent.

### Real bugs found by OSS fuzz and fixed (red -> green locally, then green on Fargate)
1. **`__proto__` header value silently dropped** in 3 parsers (`sheetToRecords` in `xlsx.ts`, `toObjects` in `csv.ts`, `parseCsvLocal` in `attendance.service.ts`): `record['__proto__'] = str` hit prototype setter and lost the string. Fixed with `Object.defineProperty` own data property (prototype untouched). Red test `proto-header-safety.test.ts` failed before fix and passed after (3/3), and `__proto__` headers now fuzzed explicitly. Import DB regressions (6 files / 37 tests) and full local API suite verified green.
2. **`cellToString` non-total** (`RangeError` on `new Date(NaN)`, `TypeError` on null-prototype objects / throwing Proxy traps): fixed total conversion returning `''` via Invalid-Date check + try/catch. Red test `cell-tostring-totality.test.ts` failed 4/5 before fix and passed **5/5** after.
3. **SQLSTATE `22021` (NUL byte) and `22003` returned HTTP 500** (found by custom fuzz `unicode-nul` on `POST /v1/employees`): mapped in `HttpExceptionFilter` to **HTTP 400** with machine codes (`DB_22021`/`DB_22003` or validation-layer `ValidationError`); server/schema codes (`42P01`, `42703`, `57014`, `53300`) verified still 500 `internal error` without message leaks. Red tests went from 500 -> 400 (`nul-byte-input.integration.test.ts` and `error-filter-pg-data.test.ts`); Fargate custom 150 fuzz went from 2 failures to **0 failures**. Zero partial rows and zero `idle in transaction` leaks asserted.
4. **SQLSTATE `22008` (`datetime_field_overflow`) 500s found by Schemathesis**: exact reproductions `GET /v1/validation/report?period=0000-00` and `GET /v1/payroll/policy?onDate=2024-13-01` both returned 500 `DB_22008`. Fixed by (a) calendar-valid boundary validation (`requireDate` for `onDate` rejecting month 13 / non-leap Feb 29; strict `YYYY-MM` month 01-12 and year 1900-2100 for validation report) and (b) mapping SQLSTATE `22008`/`22007`/`22001` to 400 in `HttpExceptionFilter`. Red tests showed 500 before fix, then **19/19 passed** across validation/filter/nul suites, local Schemathesis all 3 passes 399/399 each, and Fargate Pass 3 **1,197/1,197** cases passed.

### GitHub OSS traffic software and mass-traffic sustainability (all on isolated Fargate loopback)
- **GitHub OSS tools**: official `grafana/k6` GitHub release binary **k6 v2.4.0** (SHA-256 verified against release `checksums.txt`) and **autocannon 9.0.0** (packed from npm into temp bundle). Committed scripts under `tests/load/oss/` (Lane G on DeepSeek free). k6/autocannon harness result **`K6_AC_PASS=true`, container exit 0**:
  - k6 ramp to 800 VUs on 3 API processes (raised synthetic-tenant limits for engine measurement): **~1,392 RPS stage rate**, **0 five-hundreds, 0 cross-tenant leaks**.
  - k6 3-cycle spike to 600 VUs: **~1,349 RPS stage rate**, **0 five-hundreds, 0 leaks**.
  - k6 races: 40 VUs same idempotency key -> **1 DB row**, 6 x 2xx + 34 x clean 409, `race_5xx_count = 0`. 20 VUs concurrent new-period creation -> **1 period row, 1 x 201 + 19 x 409 (`DB_23505`), zero 5xx**.
  - autocannon at **200 / 400 / 800 connections** (limits raised on isolated synthetic tenants): **24,192 / 17,393 / 13,052 requests — all 2xx, zero 5xx, zero transport errors, zero timeouts** (throughput per shared 6-vCPU container instance budget).
  - autocannon default-limit preview flood (single tenant, 60 connections, 12s): **20,636 requests -> 10,294 2xx + 10,342 backpressure 4xx, zero 5xx, zero transport errors/timeouts**, weighted p50 ~33 ms, p99 max 77 ms. Zero `idle in transaction` leaks after runs.
  - Harness lessons documented honestly: initial k6 `status=null` empty-output exit was Linux `MAX_ARG_STRLEN` (128 KiB per env string) exceeded by a ~190 KB `TENANTS_JSON` env var (`E2BIG` at execve); fixed with compact JSON (<60 KB) plus `signal`/`error` logging and non-aborting per-tool stages.
- **Mass-traffic & sustainability controller (Pass 1 direct DB and Pass 2 PgBouncer-in-the-loop on prod pool topology)**:
  - Seed scale: 8 synthetic tenants, 2,000 employees, 4,000 users with distinct `userId` per VU (SQL bulk seed, `memberships.roles='{}'` so zero email outbox fan-out).
  - Pass 2 topology: separate `pg` (2 vCPU), `pgbouncer` sidecar, four **separate 1-vCPU API containers** (`APP_DATABASE_URL` through PgBouncer in `transaction` mode with live prod pool settings `DEFAULT_POOL_SIZE=25`, `RESERVE_POOL_SIZE=5`, `MAX_CLIENT_CONN=300`; `DATABASE_URL` direct owner like prod), and a dedicated 8-vCPU loadgen container so load generation never shares an API process cgroup. Sanity payroll compute through PgBouncer verified.
  - **Default rate limits ramp through PgBouncer**: 100 -> 300 -> 600 -> 1000 -> **1500 concurrent users** on 4 API containers: **zero 5xx, zero cross-tenant leaks, zero network errors, all 429s carry `Retry-After`, zero non-JSON 2xx responses**. At 1,500 VUs (Run B) 26,325 of 26,442 requests were 2xx and 117 clean 429 backpressure with Retry-After. At 300 VUs p95 was 25 ms.
  - **Horizontal scaling curve** (raised synthetic-tenant limits, think 50 ms): at 300 VUs 1 -> 2 -> 4 API instances measured **816.9 / 1,398.9 / 2,132.8 RPS** (ratios **1.71x** and **2.61x** over 1 instance, with p95 dropping **800 ms -> 525 ms -> 325 ms**); at 600 VUs **828.9 / 1,384.3 / 2,149.9 RPS** (**1.67x**, **2.59x**). Identical scaling curve at 256 and 512 CPU pooler runs.
  - **PgBouncer CPU A/B experiment (live prod pooler is `cpu:256` = 0.25 vCPU, fixed single task, no autoscaling target)**: comparing `cpu:256` vs `cpu:512` across identical suites gave **~0% throughput difference** (within noise at ~2.13-2.2k RPS on 4 x 1-vCPU APIs). Conclusion from measurement: at this scale API task CPU is the saturation ceiling, not PgBouncer CPU. Prod API tasks are `cpu:512` (0.5 vCPU) with max 2 tasks, so scaling task CPU or max task count is a budget decision left for owner opt-in (raising CPU increases baseline spend; no silent cost increase applied).
  - **3 spike -> cool-down cycles to 1,200 VUs** on 4 API instances: spike stage rates stable (~2.20-2.24k RPS across cycles 1, 2, 3), cool-down returns to **~222 RPS and p95 25 ms every cycle** (same as baseline p95 25 ms), `idle in transaction = 0` after every cool-down, no cumulative degradation.
  - **Noisy neighbour with default limits** on PgBouncer topology: 1 abusive user flooding preview produced ~9,700-9,855 clean **429s with `retryAfterMissingOn429 = 0` and zero 5xx**, while ~99 concurrent quiet readers got **100% 2xx at p95 25 ms**.
  - **Races under parallel background read load** (verified with exact DB checks, committed regression `apps/api/test/payroll-concurrency-races.integration.test.ts` 3/3 pass locally and in CI):
    - 40-way same idempotency key: 1 DB row, 1 distinct id, statuses only 201/409, sequential replay same id.
    - 15 distinct users with identical body on brand-new period: **1 period row, 1 active run**, all returned runIds point to that complete `COMPUTED` run with full statements, zero 5xx (`runRequestHash` coalescing + `payroll_runs_active_uq`).
    - 12 distinct users with different bodies (different employeeIds -> different `request_hash`) on one fresh period: **1 period row, exactly 1 active run, statuses only 201/409, zero 5xx**, every 201 runId has complete statements (k6 20-VU variant gave 1 x 201 + 19 x clean 409).
    - 200/300 cross-tenant IDOR probes under load: all **404**, zero 200 leaks, zero 5xx.
  - **Async worker queue burst and double-pay guard** (clean dedicated verification on fresh 2028 periods with no overlap, default rate limits untouched, **pass: true**):
    - 8 tenants x 12 distinct months = **96 independent async runs**, each user submitting 1 run: **96/96 enqueued HTTP 201 in 0.369 s** (zero 429/409/5xx).
    - 3 `worker.js` processes drained **all 96 runs to `COMPUTED` in 3.38 s total (~28.4 jobs/s end-to-end)**. **96 payroll statements, 0 accounting identity violations, 0 non-positive gross**.
    - Double-pay protection: 4 distinct-body submissions for already-computed periods were all cleanly refused **409** (never 5xx, no duplicate active run).
    - After stopping all 2 API + 3 worker processes: **DB `idle in transaction = 0` and client connection count back to 1** (the controller's own SQL client only — zero leaked API or worker connections).
  - **Production connection budget facts (read-only live probes)**:
    - `SHOW max_connections` on prod RDS (`db.t4g.micro`, PostgreSQL 17.9) measured **79** (current client backend activity at probe time: total 5, active 1, idle in transaction 0).
    - Each API task previously opened `ownerPool` (max 2) + hardcoded rate-limit pool (max 10) direct on `DATABASE_URL` on top of PgBouncer client pool (`PG_POOL_MAX=50` against PgBouncer `DEFAULT_POOL_SIZE=25`). Pool 10 vs 25 in Pass 1 gave ~0% throughput gain, confirming oversized client pools only hoard DB connections.
    - Remediation committed: `RATE_LIMIT_POOL_MAX` env support in `rate-limit.service.ts` (default **4**, integer bounds 1..32, invalid config fails startup loudly) with **5 s bounded pool checkout timeout** that fails closed into clean **503** via existing `count()` handler (`rate-limit-pool-options.test.ts` + `rate-limit.integration.test.ts` verified green), Terraform `rate_limit_pool_max` variable default 4 wired to API container env, and cutover script setting `api_pool_max = 25` (matching PgBouncer `DEFAULT_POOL_SIZE = 25` per `variables.tf` pool design rule). Max direct owner conns from rate-limit pool at max 2 API tasks drops from 20 to 8.
- Committed Playwright spec `apps/web/e2e/public-corpus-ui.spec.ts`: **3/3 passed on isolated Fargate Chromium** (XSS payload names inert with zero script execution/dialogs/page errors; import-v2 UI XLSX preview exact counts To create 2 / To update 0 / Rejected 1, Unicode name `Synthetïc Nâme 测试` and Create/Reject badges; read-only route/query tampering with zero page errors). Also included in CI `9624f22` full green run.

### Brand `hrlance` and `hrlance.in` domain preparation (live cutover intentionally deferred for owner's registrar login)
- **Site brand**: all user-visible product brand strings on web changed to **hrlance** (exact lowercase requested by owner): page titles/metadata/OpenGraph/JSON-LD, home/about headings and body copy, login/BrandMark/BrandingContext defaults, SessionRequired, contact/privacy/not-found/global-error, ARD displayNames, `llms.txt`, `index.md`, `agents.md`, `robots.txt`, API default branding fallback, invite email copy. `sitemap.xml` and `robots.txt` updated to `https://hrlance.in` and `ci.yml` web build `NEXT_PUBLIC_API_BASE_URL=https://hrlance.in`. `tools/deployed-check.mjs` Section 2 origin checks updated to accept HTTP 301 to HTTPS and added a **verified-TLS direct ALB origin check** (custom DNS lookup to ALB IP with SNI `hrlance.in`, certificate chain and hostname verification kept ON). Internal `HRMS_*` env names, `x-hrms-*` headers, package names, DB names and `hrms-prod-*` AWS prefixes intentionally unchanged. Public contact email kept as documented `.example` placeholder (no mailbox invented).
- **Git history & CI**: commits `085c8b3` (57 files) and `9624f22` (2 follow-up files for canonical build URL and HTTPS ALB check) pushed normal fast-forward to `origin/main`. CI run **51820134607** on **`9624f22302da9b083bffd4709e22fcadfe9036ae`**: **15/15 jobs `completed/success`** and ECR repositories `hrms-prod-api` and `hrms-prod-web` both verified to hold image tag `9624f22...`. (`085c8b3` CI run 51819638110 was cancelled mid-way by lead as superseded; its non-cancelled jobs were already green.)
- **Route 53 & ACM Step 1 already applied and verified** (Terraform targeted planfile guard allowed only `create` on new DNS/ACM resources — 14 creates total, zero updates/deletes to existing infra):
  - Route 53 zone `Z075989228NA7GUEYHLU1`, nameservers `ns-1302.awsdns-34.org`, `ns-18.awsdns-02.com`, `ns-1985.awsdns-56.co.uk`, `ns-710.awsdns-24.net`.
  - ACM certificate `arn:aws:acm:ap-south-1:932432120879:certificate/561ad451-9d61-4c67-8c19-a316ad7b94cc` (currently `PENDING_VALIDATION` — expected until registrar nameservers switch; 3 validation CNAMEs resolve on Route 53).
  - Mirrored mail records verified directly on Route 53 authoritative nameserver: `mxMatch: true` (all 5 Google MX), `spfMatch: true`, `dkimExactMatch: true` (multi-segment DKIM exact byte content — Terraform provider TXT records take bare inner segments joined by `" "` without outer quotes because provider adds outer quotes itself).
- **Live domain cutover NOT run yet** (owner cannot log into registrar right now; will log in later with `amit@hrlance.in`). Verified `prod.tfvars` still `use_cloudfront = true` / CloudFront URLs / `image_tag = v1-20261225-746357a` and ECS `api:27`, `web:27`, `worker:24` all `1/1` running. `tools/deployed-check.mjs` on current CloudFront production remained **40/40 PASS** earlier in session.
- **Run-later kit committed in `tools/domain-cutover/`** (`README.md`, `hrlance-cutover.mjs`, `watch-ns.mjs`, `release.json`): safe-by-default read-only preflight when run without flags (`--apply` required for real cutover), `--sha` override (defaults to verified `9624f22...` images already in ECR), `amit@hrlance.in` login steps and fallback if registrar account belongs to another Google ID, `.in` TLD no-recursion NS delegation check, mail-preserve verification from live Route 53 records into `prod.tfvars`, planfile allow-list guards on every apply, timestamped `prod.tfvars` backup outside repo, HTTPS-before-ECS safety gate, Cognito/runtime verification, `TFVARS_PROD_B64` sync when `gh` authenticated, and full live + `deployed-check` verification.
