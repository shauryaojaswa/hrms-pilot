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

## 5. Live AWS SES state today (measured live on 24 Dec, `ap-south-1`)

Checked directly against AWS account `932432120879`:

- `sesv2 get-account`: **`ProductionAccessEnabled = false` (SES SANDBOX)** (`Max24HourSend = 200`, `MaxSendRate = 1.0`/s).
- SES **account-level suppression for `BOUNCE` and `COMPLAINT` is enabled and verified** via `get-account` `SuppressionAttributes.SuppressedReasons = [BOUNCE, COMPLAINT]`.
- **SES production-access review has been SUBMITTED** (`sesv2 put-account-details` with `MailType = TRANSACTIONAL`, `ContactLanguage = EN`, `WebsiteURL = https://d2fra7jilxrhj8.cloudfront.net`, factual HR/payroll transactional use-case and `ProductionAccessEnabled = true`): **`ReviewDetails.Status = PENDING`**, `ProductionAccessEnabled` still `false` until AWS approves (typically ~24–48h). Because AWS review email notices go to account/contact addresses and the Cognito email on file is a `.example` placeholder, **check SES console → Account dashboard for review outcome** (or give a real contact email to add via `put-account-details` `AdditionalContactEmailAddresses`).
- `ses list-identities`: **`Identities` count = `0`** — **no sender domain or email identity is verified yet** (needs owner inbox click or domain DNS access; Route53 in this account holds only the private `hrms-prod.internal` zone so public DNS verification cannot be automated without domain access).
- Consequences (honest, not bypassable by code):
  - With **0 verified identities**, SES rejects any `From:` address. Email transport stays **OFF** (`notification_provider = ""`) until a sender identity is verified — otherwise `sendEmail: true` returns `emailDelivery.status: FAILED` (honest, code still returned).
  - Until AWS approves production access (while `PENDING` / in sandbox), SES delivers **only to verified recipient email addresses** (max 200/day, 1/sec). Sending to arbitrary employee emails requires both sender verification and SES production approval.

## 6. Turning real email on — exact steps

### Step A — Already DONE by agent (do NOT redo; no SMTP passwords needed from owner)

1. **Least-privilege SES SMTP IAM user + credentials created, live-verified and stored in Secrets Manager:**
   - IAM user `hrms-prod-ses-smtp` (path `/hrms/`, inline policy allowing only `ses:SendRawEmail` and `ses:SendEmail`), **exactly 1 active access key**.
   - Access key secret converted to an SES SMTP password using **AWS's official region-bound algorithm** (`VERSION = 0x04`, HMAC-SHA256 chain `11111111` → `ap-south-1` → `ses` → `aws4_request` → `SendRawEmail` — PowerShell result cross-checked byte-identical against AWS's published Python code). The raw AWS secret key is never used as the SMTP password and never persisted.
   - **Live SMTP verification passed:** STARTTLS on `email-smtp.ap-south-1.amazonaws.com:587` + `AUTH LOGIN` returned **`235`** (attempt 1 returned `535` while new IAM key propagated; attempt 2 returned `235`). `QUIT` was issued **before `MAIL FROM` — zero emails were sent during credential testing**. `iam simulate-principal-policy` for `ses:SendRawEmail` returned `allowed`.
   - Stored in AWS Secrets Manager (`ap-south-1`) as **plain string secrets** (not JSON) in Terraform-managed secret containers, with round-trip `GetSecretValue` equality verified:
     - `hrms-prod/smtp-user` (`aws_secretsmanager_secret.smtp_user`)
     - `hrms-prod/smtp-password` (`aws_secretsmanager_secret.smtp_password`)
   - Secret **values** were written out-of-band via `put-secret-value` so they never appear in Terraform state, tfvars, git or logs.

### Step B — Owner's only remaining input (one link click) + agent turn-on

1. **Verify a sender email address you can open** (e.g. a real inbox address you give the agent):
   - Tell the agent the sender address. Agent runs `aws sesv2 create-email-identity --email-identity <address> --region ap-south-1` (or `aws ses verify-email-identity`). AWS emails a verification link to **that inbox** — **you click it**.
   - Agent confirms `VerifiedForSendingStatus = true` before configuring `notification_email_from`. Never set an unverified `From` address.
   - **Attach pre-built configuration set + event pipeline (already deployed and live-tested):** `infra/terraform/ses-events.tf` created configuration set `hrms-prod-transactional` (reputation metrics on, `suppression_options = [BOUNCE, COMPLAINT]`), event destination `hrms-prod-ses-events-to-sns` (`BOUNCE`, `COMPLAINT`, `DELIVERY`, `REJECT`) → SNS `hrms-prod-ses-events` → SQS `hrms-prod-ses-events` (SSE-SQS, 14-day retention, confirmed subscription; live SNS→SQS marker delivery verified). Agent attaches it to the verified identity with:
     `aws sesv2 put-email-identity-configuration-set-attributes --email-identity <verified-identity> --configuration-set-name hrms-prod-transactional --region ap-south-1`
     Because it is the **identity default configuration set**, `SmtpNotificationTransport` needs no code or header change — every email from that identity emits events into the durable SQS queue. (Event JSON contains recipient addresses inside our own AWS account's encrypted queue; never paste payloads into logs/chat.)
2. **For end-to-end delivery proof while SES is still in sandbox:**
   - Verify **one recipient inbox you can open** the same way (`create-email-identity` → click link). SES sandbox allows real delivery **to verified recipient addresses**, so agent can send a real invite email from the product to that inbox and confirm both SMTP acceptance and actual inbox receipt.
3. **Agent turn-on (no code build, no manual secret ARNs needed):**
   - `email.tf` already defaults `effective_smtp_user_secret_arn` / `effective_smtp_password_secret_arn` to the two Secrets Manager containers above, and `local.email_secret_arns_for_iam` automatically grants `aws_iam_policy.ecs_execution` `GetSecretValue` on both **whenever `notification_provider != ""`**.
   - Add/update in gitignored `infra/terraform/envs/prod.tfvars` (keeping `clamav_enabled = true` and `virus_scan_required = true` intact):
     ```hcl
     notification_provider   = "ses"
     notification_email_from = "<verified-sender-address>"
     ```
     (Leave `smtp_user_secret_arn` and `smtp_password_secret_arn` empty — defaults resolve automatically.)
   - Targeted Terraform apply (**`aws_iam_policy.ecs_execution` must be included** so the execution role can read the newly attached secret ARNs and `GetSecretValue` does not fail with `ResourceInitializationError`):
     `terraform apply -var-file=envs/prod.tfvars -target=aws_iam_policy.ecs_execution -target=aws_ecs_task_definition.api -target=aws_ecs_task_definition.worker -target=aws_ecs_service.api -target=aws_ecs_service.worker -auto-approve`
   - `SmtpNotificationTransport` is already in deployed images (`v1-20261224-6d17851` and later), so **no image build is required** for this flag flip.
4. **Verify live:**
   - `api` and `worker` tasks `running=1/1` and `HEALTHY` on new task definitions; Secrets Manager `SMTP_USER`/`SMTP_PASS` injected as plain `valueFrom` ARNs (`local.email_container_secrets`).
   - Issue a test invite via `/employees` with `Also email invite codes` checked to a verified employee recipient → response shows `emailDelivery.status: 'SENT'` with real `providerMessageId`, and the real inbox receives the message containing the invite code and `/login` instructions.

## 7. Security & honesty invariants (never relaxed)

- Invite codes hashed at rest, single use, expiring (max 720h), rate-limited at redemption, never in URLs/audit/logs/browser storage.
- Deny-by-default RBAC (`hr.write` + unrestricted scope to mint/revoke; `hr.view` to read states; self-principal sees only own records via RLS).
- Email transport default is OFF and **refuses** rather than fake-sending; `emailDelivery.status: 'SENT'` appears only after SMTP server accepts message and returns a real response; never claim live delivery without a verified inbox receipt.
- Aadhaar import linkage stays paused: uploads only, never auto-verified or linked to Aadhaar numbers.
