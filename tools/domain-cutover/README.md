# hrlance.in end-to-end domain cutover runbook (`hrlance` brand)

This folder contains a **safe, ready-to-run-later kit** to move the production site and API from the temporary CloudFront test hostname to **`https://hrlance.in`**, with the whole site branded **`hrlance`**.

**Current state (deliberately unchanged until you choose to run it):**
- **Live production is untouched** and still healthy on `https://d2fra7jilxrhj8.cloudfront.net` (`use_cloudfront = true`, API `api:27`, web `web:27`, DB on 88 migrations).
- **Already created on AWS and in Terraform state** (via a verified DNS-only apply):
  - Route 53 hosted zone **`Z075989228NA7GUEYHLU1`** for `hrlance.in`.
  - ACM certificate **`arn:aws:acm:ap-south-1:932432120879:certificate/561ad451-9d61-4c67-8c19-a316ad7b94cc`** in `ap-south-1` covering `hrlance.in`, `api.hrlance.in`, `www.hrlance.in` (status `PENDING_VALIDATION` until nameservers switch, then auto-validates via the validation CNAMEs already on Route 53).
  - ALB Alias A/AAAA records on Route 53 for the apex, `api.` and `www.` subdomains.
  - **Your Google Workspace mail records mirrored and verified on Route 53 nameservers**: all 5 Google MX records (`amit@hrlance.in` mail routing), the exact SPF TXT (`v=spf1 include:_spf.google.com ~all`), and the exact multi-segment Google DKIM TXT. Mail keeps working after nameserver delegation.
- **Already built and CI-verified container images** on commit **`9624f22302da9b083bffd4709e22fcadfe9036ae`** (CI run `51820134607`, **15/15 jobs `success`**, including Playwright):
  - ECR repositories `hrms-prod-api` and `hrms-prod-web` both hold images tagged `9624f22302da9b083bffd4709e22fcadfe9036ae`, already pushed.
  - Web bundle was built with `NEXT_PUBLIC_AUTH_MODE=jwt` and `NEXT_PUBLIC_API_BASE_URL=https://hrlance.in` (one canonical origin: web pages on `hrlance.in`, API on `hrlance.in/v1/*` and `hrlance.in/health*` via ALB path rules; `api.hrlance.in` also routes to API). `www.hrlance.in` 301-redirects to `https://hrlance.in`.
  - Site headings, title, metadata, logo fallback, public text files, and JSON-LD all say **`hrlance`**.

> **New to using the hrlance HR/payroll website itself?** Read the plain-English, non-technical training guide with exact button names and click steps: **`docs/HRLANCE-USER-TRAINING-GUIDE.md`**.

---

## 1. Logging in with `amit@hrlance.in` (your email)

`amit@hrlance.in` is your real mailbox on Google Workspace (Google MX and DKIM records are live on `hrlance.in`). Two ways to use it to reach domain DNS settings:

### Option A — Sign in with Google using `amit@hrlance.in` (easiest)
1. Open **`https://domains.squarespace.com/`** (Google Domains domains are now managed at Squarespace Domains).
2. Click **Continue with Google** and enter **`amit@hrlance.in`** as the account email.
   - A Google Workspace account **is** a Google account, so `amit@hrlance.in` signs in at Google's normal login page with **the password of that Google Workspace mailbox**.
   - Type the password **only** into Google's official sign-in page in your browser. **Never share your password, OTP or reset link with anyone or any AI.**

### Option B — Email + Squarespace password (set via Forgot password)
1. On `domains.squarespace.com` choose email/password login, click **Forgot password?**, and enter **`amit@hrlance.in`**.
2. Open your **`amit@hrlance.in`** inbox (Gmail / Google Workspace webmail) and click Squarespace's reset link inside it.
3. Set your own private Squarespace password, then log in with `amit@hrlance.in` + that password.

### Important fallback: what if `amit@hrlance.in` logs in but `hrlance.in` is not in the list?
`hrlance.in` was bought on Google Domains last year. The registrar account belongs to **whichever Google account completed that purchase**. `amit@hrlance.in` is the domain's mail identity, but the purchase may have been made with another Google account (for example a personal `@gmail.com` account).
- If `hrlance.in` does not appear after signing in with `amit@hrlance.in`, sign out and repeat Step 1 with **the other Google account you used last year to buy `hrlance.in`**.
- You can also open `https://domains.google.com/` — it redirects to the correct Google/Squarespace domain console for that account.

---

## 2. Set the 4 custom nameservers at the registrar

Inside `hrlance.in` domain settings: **DNS** (or **DNS settings**) → **Nameservers** → choose **Custom nameservers / Use custom name servers** (not default Squarespace nameservers, not Google Cloud DNS).

Replace all four `ns-cloud-b1..b4.googledomains.com` values with:

```text
ns-1302.awsdns-34.org
ns-18.awsdns-02.com
ns-1985.awsdns-56.co.uk
ns-710.awsdns-24.net
```

Click **Save**.

---

## 3. Watch the nameserver switch (read-only, no AWS calls)

From the repository root:

```powershell
node tools/domain-cutover/watch-ns.mjs
```

- Checks the parent **`.in` TLD nameservers with no recursion** (recursive resolver cache TTLs never give a stale answer).
- Prints `delegatedToRoute53: true` and exits `0` once the 4 Route 53 nameservers are authoritative. Also shows `publicMxCountOn1111` (expected `5` for your Google mail records).
- One-shot check only: add `--once` (`exit 2` means not delegated yet; `0` means already delegated).

---

## 4. Read-only preflight (`--dry-run` — zero changes)

Safe to run **before or after** pasting nameservers. Never edits files and never changes AWS:

```powershell
node tools/domain-cutover/hrlance-cutover.mjs
```

Verifies and prints a JSON `PREFLIGHT_REPORT` with:
- Route 53 zone ID and 4 nameservers match `release.json`.
- ACM certificate exists with `hrlance.in`, `api.hrlance.in`, `www.hrlance.in` (prints current `acmStatus`, normally `PENDING_VALIDATION` before nameserver switch).
- MX (all 5 Google MX), SPF and DKIM records verified directly on a Route 53 authoritative nameserver.
- Both ECR images for the verified commit SHA exist.
- `terraform validate` exit `0` and `prod.tfvars` present.

---

## 5. Run the end-to-end integration (`--apply`, only after nameservers saved)

When you have pasted and saved the 4 nameservers (and ideally `watch-ns.mjs` shows `delegatedToRoute53: true`):

```powershell
node tools/domain-cutover/hrlance-cutover.mjs --apply
```

Optional: deploy a **different, newer** CI-green commit's images instead of the default `9624f22...` (both `hrms-prod-api:<sha>` and `hrms-prod-web:<sha>` must already exist in ECR):

```powershell
node tools/domain-cutover/hrlance-cutover.mjs --apply --sha <full-commit-sha>
```

### AWS credentials & prerequisites on the machine running it
- Node 22+, Terraform CLI (uses `TERRAFORM_BIN` if set, otherwise `terraform` on PATH; also knows the default Windows path on this laptop), `aws` CLI, pure Node UDP/53 non-recursive TLD queries (no PowerShell required).
- On this laptop it automatically uses the auto-refreshing `credential_process` config (`D:\code\cache\temp\opencode\aws-tf-config`), so long Terraform/CloudFront steps never fail from 15-minute exported-token expiry. To use a different config explicitly, set `AWS_CONFIG_FILE` before running.
- On any other machine, load credentials first (e.g. `. .\infra\scripts\aws-env.ps1` or `aws configure`), or set `AWS_CONFIG_FILE`/`AWS_PROFILE`.
- If `gh` CLI is logged in, `TFVARS_PROD_B64` is auto-synced at the end. If not logged in, cutover still succeeds and prints a reminder to sync `TFVARS_PROD_B64` so GitHub's `deploy-infra` workflow never reverts domain settings.

### What `--apply` does, phase by phase (all guarded)
Before touching `prod.tfvars`, a timestamped backup is saved **outside the repo** (`HRMS_CUTOVER_WORK_DIR` or OS temp `hrlance-domain-cutover/`). Every Terraform apply writes a saved plan file and checks `terraform show -json` against a **per-phase allow-list** — if any unexpected resource would be updated or deleted (for example pre-existing unrelated RDS parameter-group or SES config-set diffs), it **refuses to apply** and stops with logs saved.

1. **Phase A — DNS delegation**: waits up to 30 minutes for `.in` parent nameservers to delegate to our 4 Route 53 nameservers (sends RD=0 non-recursive UDP DNS queries directly to parent TLD servers via `dns-delegation.mjs`, no recursive cache). If not delegated, stops without changing `prod.tfvars`.
2. **Phase B — SSL certificate**: writes domain and mail-preserve settings to `prod.tfvars` and applies only `aws_acm_certificate_validation.app`, then verifies ACM status is **`ISSUED`**.
3. **Phase C — HTTPS ALB first**: creates only the HTTPS listener and its 4 rules (`web` host rule, `api` fallback, `www` → apex 301 redirect, and `/v1/*` + `/health*` paths on apex to API). **Before touching ECS**, it requires `https://hrlance.in/health`, `https://api.hrlance.in/health` and `https://hrlance.in/login` to all return `200`. If not healthy, it stops while the old CloudFront/HTTP path is still intact.
4. **Phase D — Rolling ECS deploy & Cognito**: applies only `api`/`web`/`worker` task definitions & services and `aws_cognito_user_pool_client.spa`, waits for `ecs wait services-stable`, then reads the **running** task definitions from AWS and asserts they run the expected `<sha>` images and env (`COGNITO_REDIRECT_URI = https://hrlance.in/v1/auth/callback`, pools `PG_POOL_MAX=25`, `RATE_LIMIT_POOL_MAX=4`). Verifies Cognito `CallbackURLs` (`https://hrlance.in/v1/auth/callback`) and `LogoutURLs` (`https://hrlance.in/`). Existing tenants, users and payroll data in RDS are untouched.
5. **Phase E — HTTPS canonical redirects**: switches port 80 to a `301` HTTPS redirect and removes the temporary CloudFront test distribution (`use_cloudfront = false`). WAF stays attached to the ALB (`aws_wafv2_web_acl_association.alb`). `COOKIE_DOMAIN` is `.hrlance.in` with `Secure` + `SameSite=Lax` cookies on HTTPS.
6. **Phase F — Live proof**: checks home page brand (`hrlance`) and HSTS/security headers, HTTP → HTTPS redirect, `www` → apex redirect, `/health` on apex and `api.` subdomain, `sitemap.xml` URLs on `https://hrlance.in` (no CloudFront host), ARD manifest anchored to `hrlance.in`, and runs the full `node tools/deployed-check.mjs --host hrlance.in` (must exit `0` with `N/N checks passed`). Writes `hrlance-cutover-result.json` into the work directory and prints `HRLANCE_CUTOVER_PASS=true`.

**Resumable:** if a network timeout or interrupted run stops partway, re-running `node tools/domain-cutover/hrlance-cutover.mjs --apply` is safe — already-applied resources show `no-op` plans and completed phases skip cleanly.

### If you prefer me to run it for you later
Do Step 1–2 yourself in your browser (paste the 4 nameservers at your registrar), then reply **`done`** in this chat. I will run `watch-ns.mjs`, the preflight, and `hrlance-cutover.mjs --apply` and supervise every phase to verified completion.

---

## 6. What is intentionally NOT done automatically (human/external gates after cutover)

Never claimed or fabricated by scripts:
- **Sending any email to `amit@hrlance.in` today**: no SES verification email has been triggered. Your existing Google Workspace mail on `amit@hrlance.in` is untouched and preserved.
- **Contact page email placeholder**: public contact/JSON-LD support email intentionally remains the documented reserved placeholder (`support@hrhq.example`) rather than inventing a mailbox. Once you tell me which real `@hrlance.in` mailbox you want published (e.g. `amit@hrlance.in` or a dedicated `support@hrlance.in` alias you create in Google Workspace), that is a small follow-up change.
- **Outgoing email via AWS SES**: `SES ProductionAccessEnabled` was `false` / `DENIED` earlier and remains an AWS review gate. With real domain `https://hrlance.in`, real verified sender/domain identity, and a real contact inbox (`amit@hrlance.in`), the documented re-application path is in `docs/OWNER-EXECUTION-GUIDE.md`. Cognito's built-in password-reset emails work independently of SES production access.
- **Owner human actions after go-live**: real sign-up/sign-in smoke at `https://hrlance.in/login`, parallel payroll sign-off by two humans, CA/statutory decisions, and bank/portal validations — all tracked in `docs/OWNER-EXECUTION-GUIDE.md`.
