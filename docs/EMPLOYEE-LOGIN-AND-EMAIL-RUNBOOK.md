# Runbook: employee login accounts, invite batches, document uploads, and email delivery

Owner flow (24 Dec 2026): *"We will create the company under that, give the list of employees and continue according to that, and will add on as per we go."* Aadhaar linkage on import is **paused by owner decision** — only an upload option is provided; uploads never auto-link to Aadhaar numbers and never auto-verify.

## 1. Creating the company (once per company, N companies allowed)

1. Open **`/companies`** after signing in at **`/login`** as a platform operator (`/companies` shows `"Company administration is for platform operators"` for an ordinary tenant user).
   - **Verified live prod state (24 Dec):** `platform_operators` table currently has **`0` rows** and the prod Cognito user pool `hrms-prod-users` has **`1` user** (counts checked via VPC DB task and `cognito-idp list-users`). So operator registration for that Cognito account is required before `/companies` opens.
   - Operator registration is a row in `platform_operators` (`cognito_sub` = your Cognito user's `sub` claim, `status = 'ACTIVE'`). The agent can register the single existing Cognito account without ever printing its `sub` or email (reads `sub` in memory and passes it to a parameterised SQL insert via VPC task env override — never on a command line or in logs).
   - **Zero-company bootstrap support (added in this batch):** previously an operator with 0 companies got `401 this operator has no company to sign in to` at callback and could never reach `/companies` via cookie session — fixed. Now callback for an ACTIVE platform operator with 0 companies issues a narrow **HMAC-signed, HttpOnly `hrms_operator` cookie** (8h expiry, signed with `SESSION_SECRET`, never accepted by `TenantGuard` or ordinary tenant routes) and 302-redirects straight to **`/companies`**. `/v1/auth/tenants`, `/v1/auth/me`, `/v1/platform/tenants` accept this cookie for the operator only; `POST /v1/platform/tenants` also checks `Origin` against `WEB_APP_URL`/`CORS_ORIGINS`. Once a company is created (creator is bound automatically by `platform.createCompany` → `bindTenant`), clicking **`Enter <company>`** calls `POST /v1/auth/switch-tenant` which creates an **ordinary `app_sessions` session cookie**, clears the operator bootstrap cookie, and reloads into that company. Ordinary non-operator users and tampered/non-active operator cookies remain refused.
2. In the **`Add a company`** card on `/companies`, fill:
   - `Company name` (required)
   - `Legal entity name` (defaults to company name if blank)
   - `States` (required — two-letter codes comma separated, e.g. `MH` or `MH, KA`)
   - `Payroll start date` (date)
   - `Cycle kind` (`CALENDAR_MONTH` or `ANCHOR_DAY` + `Anchor day`), optional `Pay day`
   - Click **`Create company`**.
3. `Create company` provisions the company as its **own tenant** (starter kit: legal entity, work location(s), 9 standard `document_types`, system `employee_field_definitions`, default cycles/roles). Re-submitting the same company name reports `already existed - nothing was created` (never duplicates).
4. Enter the company via **`Enter <company name>`** / the `Company` switcher in the top bar — switching re-binds session context on the server.

## 2. Giving the employee list (bulk Excel or manual, add on later anytime)

- **Bulk Excel:** open **`/employees/import-v2`** inside that company:
  - Recognised headers include `Emp Code`, `Employee Name` (also `Name`), `DOJ` (date of joining), and **`Email`** (aliases: `Email`, `Email id`, `Email address`, `E mail`). Other mapped fields: `DOB`, `Gender`, `Father's Name`, `Mobile`, `UAN`, `PAN`, etc.
  - **Important for login invites:** every employee who will receive a login invite **must have an email address on file** (backend refuses invite issue with HTTP 400 without it — matches how invites bind to a Cognito identity at sign-in and reject `EMAIL_MISMATCH` if they sign in with a different email).
  - Select `Work location`, click **`Preview workbook`**, check counts and issues. Resolve any `NEEDS_DECISION` rows right in the **`Rows needing your decision`** section (`Resolve row <n> as new`, `Link row <n> to <code>`, `Skip row <n>`). Then **`Commit import`**.
  - **Codeless rows option (off by default):** if some rows have names but no `Emp Code`, open **`Setup → Employee code rule`** (`/setup/employee-code`), set a pattern (e.g. `EMP-{SEQ:4}` or `NAPS-{SEQ:4}`), enable **`Enable automatic employee codes`**, tick **`Apply to Excel employee import`** and click **`Save employee code policy`**. Re-preview then stages named codeless rows as `CREATE` (`AUTO_CODE_ON_COMMIT`). Rows matching an existing employee by PAN/UAN or near-match still go to `NEEDS_DECISION` so re-uploads never create duplicates. Explicit codes are never changed.
- **Manual / add-on later:** `/employees` → add employee individually at any time. Nothing requires importing the whole company at once — invite batches and later employee additions are independent.
- **Document uploads option (after import or anytime):**
  - Result card on `/employees/import-v2` has **`Upload employee documents`** link → `/documents/bulk-upload`.
  - `/employees` has **`Upload employee documents (bulk)`** link and per-employee **`Documents`** tab (`/employees/<id>/documents`) which already has an upload file control per document type.
  - Bulk naming convention on `/documents/bulk-upload`: `<employeeCode>__<DOCUMENT_TYPE>.<ext>` (e.g. `EMP-0012__AADHAAR.pdf`). Upload attaches to that employee's checklist **by employee code** only.
  - **Aadhaar rule (owner decision):** Aadhaar scan linkage from imports is **paused**. Uploading an Aadhaar scan does **not** set or match `aadhaar`/`aadhaar_ref`, does **not** verify identity and leaves status **`on file and NOT verified`** (`NOT_SCANNED` virus status unless ClamAV configured). Prod S3 bucket + KMS encryption and IAM grants are live and verified.

## 3. Issuing login invites in batches (incremental — add on as you go)

Use the **`Employee login invites`** card on **`/employees`**:

1. Either paste employee codes into **`Employee codes for invites`** (newline- or comma-separated, up to **200 per batch**), or click **`Fill codes from employees on page`** to load the employees currently listed (adjust to the batch you want).
2. Optional `Invite expiry hours` (default `168` = 7 days, range 1..720; hard max 720h / 30 days).
3. Leave **`Also email invite codes`** **unchecked** until email delivery is configured and verified (section 5). Even unchecked, `Issue login invites` always returns the one-time codes for CSV download.
4. Click **`Issue login invites`**. Each code is processed independently:
   - Rows for valid employees with an email on file appear in **`Issued login invites`** (`Issued: N`).
   - Employees with no email on file, unknown codes or employees already bound/otherwise refused appear under **Not issued** with the exact API reason (`Not issued: M`) — one bad row never stops the batch.
5. **Codes are shown ONCE.** Immediately click **`Download invites CSV`** → file `employee-login-invites.csv` with columns `Employee code,Invite code,Expires at` (formula-safe escaping; codes never stored in `localStorage`/`sessionStorage`/URLs). Send each employee their own row (by your own WhatsApp/email channel while SMTP is off).
   - Reissuing for the same employee creates a new `PENDING` invite code; revoking an outstanding code is available on the employee's **`Documents`** page (`/employees/<id>/documents`, invite panel) or `POST /v1/employees/:id/invites/:inviteId/revoke`.
   - Already bound employees (`memberships` bound to `employee_id`) do not need another invite.
6. **What the employee does:**
   - Open the portal sign-in page **`/login`** → **`Have an invite code?`** → enter `Invite code` → starts secure `POST /v1/auth/join` (code sent in POST body, never in URL; rate-limited per IP and per code) → redirected to Amazon Cognito Hosted UI.
   - At Cognito, click sign-up and create account using **the exact work email on file in the employee master** (`allow_admin_create_user_only = false` — self sign-up enabled in `cognito.tf`). Verify email if prompted by Cognito, complete sign-in.
   - Callback binds that Cognito identity to the **employee named by the invite** (redeemer never chooses employee or tenant). Invite becomes `REDEEMED` (single use). Employee lands on self-service (`/self`) seeing only their own payslips/attendance/leave/documents (RLS + self-principal enforced).

## 4. Email transport in the product (built and tested, off by default)

- `SmtpNotificationTransport` (`apps/api/src/notifications/notification-transport.ts`) uses `nodemailer` (already bundled in `api` and `worker` images) via the shared factory `buildNotificationTransport()`:
  - `NOTIFICATION_PROVIDER=smtp` → uses `SMTP_HOST` (required), `SMTP_PORT` (default 587, `requireTLS: true`; port 465 → `secure: true`), `SMTP_USER`/`SMTP_PASS` via `SMTP_USER`/`SMTP_PASS`, and `NOTIFICATION_EMAIL_FROM` (or `SMTP_FROM` / `MAIL_FROM`) for `From:`.
  - `NOTIFICATION_PROVIDER=ses` → same SMTP transport against **Amazon SES SMTP endpoint** `email-smtp.<AWS_REGION>.amazonaws.com` (default region `AWS_REGION` = `ap-south-1` in prod tasks; `SMTP_HOST` overrides if set).
  - Factory never throws at boot; misconfiguration refuses inside `send()` with `NotificationConfigurationError` (message stays `QUEUED`/owed for outbox rather than marked `SENT`). SMTP rejection throws `NotificationDeliveryError` (`FAILED`) with safe code only. Delivery success returns only real server `messageId`. Plain-text bodies only; `rejectUnauthorized` never disabled; non-`EMAIL` channels refused honestly by SMTP transport.
  - **Both API and worker** already call `buildNotificationTransport()`, so notification outbox draining on the worker (payslip/notification emails) and invite emails on the API use the same real transport automatically once env is configured.
- Invite API supports optional `sendEmail: true` on `POST /v1/employees/:id/invites`: sends **after DB transaction commits**; returns `emailDelivery: { status: 'SENT', providerMessageId? }` or `{ status: 'FAILED', message }` alongside `code` (so operator never loses the one-time code even if mail fails). Invite codes NEVER appear in audit rows, logs or error strings (`employee_invite.email_delivery` audit row stores `{ status }` only). Default (`sendEmail` omitted/false) response shape is unchanged (`{ invite, code }`).

## 5. Live AWS SES state today (measured read-only on 24 Dec, `ap-south-1`)

Checked directly against AWS account `932432120879`:

- `sesv2 get-account`: **`ProductionAccessEnabled = false` (SES SANDBOX)**, `SendingEnabled = true`.
- `ses get-send-quota`: **`Max24HourSend = 200`**, `MaxSendRate = 1.0`/s, `SentLast24Hours = 0`.
- `ses list-identities`: **`Identities` count = `0`** — **no sender domain or email identity is verified yet**.
- Consequences (honest, not bypassable by code):
  - With **0 verified identities**, SES rejects any `From:` address. Email transport must stay **OFF** until a sender identity is verified — otherwise every invite marked `sendEmail: true` returns `emailDelivery.status: FAILED` (honest, code still returned) and outbox email messages stay undelivered.
  - In **SES sandbox**, even after a sender is verified, SES delivers **only to verified recipient email addresses** (and at most 200/day, 1/sec). Sending to arbitrary employee emails requires moving SES to production.

## 6. Turning real email on — exact steps

### Step A — Owner choices needed (cannot be fabricated)

1. **Sender address / domain you control**, e.g. `no-reply@yourcompanydomain.com` or `hr@yourcompanydomain.com`.
   - *Email-address verification* (simplest, works without DNS changes): owner confirms which email inbox they can open. Agent runs `aws ses verify-email-identity --region ap-south-1 --email-address <address>`; AWS sends a verification email; **owner clicks the link inside that email inbox**. Agent then confirms verification status is `Verified` via `aws ses get-identity-verification-attributes`.
   - *Domain verification* (recommended for production `no-reply@domain` sending to all staff): agent runs `aws ses verify-domain-identity` (+ DKIM via `verify-domain-dkim`) and gives owner the TXT/CNAME records to add at their DNS host (or agent adds them if owner provides DNS access). Then verify `DomainVerificationStatus = Success`.
2. **Sandbox test first (works before AWS approves production access):**
   - Verify **one test recipient email address you control** the same way (`verify-email-identity` → click link). In sandbox, SES can deliver real mail to that verified address! Agent can then prove a real end-to-end email from the product (`employee_invite` or notification test) with real SMTP acceptance and `messageId`.
3. **Production access (to email all employees without pre-verifying each inbox):**
   - Request production access via AWS SES console (or `aws sesv2 put-account-details` submitted by agent **only with owner-supplied** `WebsiteURL`, `MailType` (`TRANSACTIONAL`), `UseCaseDescription` and `AdditionalContactEmailAddresses`, after owner explicitly asks to submit). AWS reviews typically take ~24–48h. Agent never invents website URLs or use-case claims to AWS review.
   - Alternatively, for a tiny first pilot group, each employee's email can be individually verified via link click (slow beyond a handful of people).

### Step B — SMTP credentials in Secrets Manager (never in tfvars or git)

1. Generate **SES SMTP credentials** in AWS region **`ap-south-1`** (AWS Console → SES → SMTP settings → *Create SMTP credentials* — creates an IAM user with `ses:SendRawEmail` and shows **SMTP username** and **SMTP password** once; use SES SMTP password, NOT raw AWS secret key, unless derived via AWS SigV4 SMTP algorithm). Restrict to least-privilege `ses:SendEmail`/`ses:SendRawEmail` on the verified identity if creating IAM policy yourself.
2. Store both in AWS Secrets Manager in `ap-south-1` (values written directly via `aws secretsmanager create-secret` — never echoed into logs/reports):
   - e.g. `hrms-prod/smtp-user` (plain string = SMTP username)
   - e.g. `hrms-prod/smtp-pass` (plain string = SMTP password)
   - Note exact secret ARNs returned (`arn:aws:secretsmanager:ap-south-1:932432120879:secret:...`).
3. Add to gitignored `infra/terraform/envs/prod.tfvars`:
   ```hcl
   notification_provider     = "ses"   # uses email-smtp.ap-south-1.amazonaws.com:587 STARTTLS via SmtpNotificationTransport
   notification_email_from   = "hr@<verified-domain>"   # or verified email address
   smtp_user_secret_arn      = "arn:aws:secretsmanager:ap-south-1:932432120879:secret:..."   # hrms-prod/smtp-user ARN
   smtp_password_secret_arn  = "arn:aws:secretsmanager:ap-south-1:932432120879:secret:..."   # hrms-prod/smtp-pass ARN
   ```
4. Targeted Terraform apply on **`aws_iam_policy.ecs_execution`**, **`aws_ecs_task_definition.api`**, **`aws_ecs_task_definition.worker`**, **`aws_ecs_service.api`**, **`aws_ecs_service.worker`**:
   `terraform apply -var-file=envs/prod.tfvars -target=aws_iam_policy.ecs_execution -target=aws_ecs_task_definition.api -target=aws_ecs_task_definition.worker -target=aws_ecs_service.api -target=aws_ecs_service.worker -auto-approve`
   (images containing `SmtpNotificationTransport` are already deployed as `v1-20261224-6d17851`, so no new image build is needed when turning email on unless `main` has moved on — if deploying a newer `main` commit, push images first).
   - `email.tf` injects `NOTIFICATION_PROVIDER`, `NOTIFICATION_EMAIL_FROM`, `SMTP_PORT`, and Secrets Manager `SMTP_USER`/`SMTP_PASS` via `valueFrom` into **both** `api` and `worker` containers.
   - **IAM detail (exact):** execution role policy `aws_iam_policy.ecs_execution` (statement `ReadDatabaseSecretsOnly`) lists secret ARNs **explicitly** (it does NOT allow `*`). `iam.tf` extends that list with `compact([var.smtp_user_secret_arn, var.smtp_password_secret_arn])`, so `aws_iam_policy.ecs_execution` MUST be in the `-target` list above alongside the ECS tasks/services — omitting it makes ECS agent `GetSecretValue` fail with `ResourceInitializationError` at startup when new secret ARNs are added. Secrets encrypted with default `aws/secretsmanager` need no extra KMS grant (if using a custom KMS CMK instead, grant `kms:Decrypt` via key policy to `hrms-prod-ecs-execution`).
5. Verify live:
   - New `api`/`worker` tasks `running=1/1` and healthy.
   - With a verified recipient (sandbox) issue a test invite for a test employee via UI with `Also email invite codes` checked → `Email status` shows `SENT` with real `providerMessageId`, and test inbox receives mail with code and login instructions.
   - Also verify notification outbox worker path sends a queued email notification and records provider message id.

## 7. Security & honesty invariants (never relaxed)

- Invite codes hashed at rest, single use, expiring (max 720h), rate-limited at redemption, never in URLs/audit/logs/browser storage.
- Deny-by-default RBAC (`hr.write` + unrestricted scope to mint/revoke; `hr.view` to read states; self-principal sees only own records via RLS).
- Email transport default is OFF and **refuses** rather than fake-sending; `emailDelivery.status: 'SENT'` appears only after SMTP server accepts message and returns a real response; never claim live delivery without a verified inbox receipt.
- Aadhaar import linkage stays paused: uploads only, never auto-verified or linked to Aadhaar numbers.
