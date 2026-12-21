# ONBOARDING-DESIGN

**Status:** design only. No code, no migration, no provider linked.
**Date:** 21 December 2026.
**Scope:** employee self-onboarding with a document vault, an Aadhaar/PAN **verification seam** (no
API), payroll assignment, an offer letter with a signature seam, Excel attendance, variable salary
periods, tenant branding, and an audited admin override.

This document was written against the repository as it is today. Where it says "already exists",
the file is named. Where a legal provision is cited, the source is in §9. Where a legal question
could not be settled, it is in §8 (**COULD NOT VERIFY**) and nowhere else is it asserted.

---

## 0. The short version

| # | Feature | The smallest honest design | Depends on |
|---|---|---|---|
| 1 | Self-onboarding documents | A document vault: per-tenant requirement list, one S3 prefix, an append-only event log, a self-only API whose routes carry **no employee id at all** | §2.1 (self principal), §2.2 (storage) |
| 2 | Verification seam | One interface `IdentityVerifier`; the only adapter is `NoopVerifier`, which returns `NOT_VERIFIED` for everything and **cannot** return `VERIFIED` (the DB refuses the row too) | 1 |
| 3 | Payroll assignment + offer letter | Reuse `employee_salary_versions` and the payroll engine for the numbers; a new `packages/letters` renders the PDF; acceptance is recorded as **acceptance, not a digital signature** | 1, 6, existing salary |
| 4 | Attendance from Excel | Mostly exists: `POST /v1/importers/xlsx` already writes attendance days. Add an attendance-only endpoint that **never creates employees**, an upsert, a template and a coverage report | - |
| 5 | Variable periods | Explicit period rows are the source of truth (`period_key`), a per-tenant anchor only **generates** them; statutory reconciliation per wage month is a second phase | - |
| 6 | Company logo | `tenant_branding` table, fed into the shell and into the payslip/letter models | - |
| 7 | Audited override | A documents gate on the run + an append-only `onboarding_overrides` row with a reason, a missing-document snapshot, and a loud surface on the run | 1, 2 |

**The riskiest part is not the documents: it is the principal.** The current scope model cannot
express "this user may touch exactly one employee and nothing else"; §2.1 and §5(a) design that
dimension, and every self-service feature depends on it.

---

## 1. What already exists (do not rebuild it)

Read this before the feature sections; each entry is a thing the design reuses.

### 1.1 Identity and tenancy

| Thing | Where | What it gives the new features |
|---|---|---|
| Session cookie → tenant context | `apps/api/src/session/session.service.ts`, `session.store.ts`, `apps/api/src/tenancy/tenant.guard.ts` | The credential. The browser holds no token; the session row is in Postgres |
| Scope resolution | `apps/api/src/tenancy/scope.ts` | `employeeId` (self), `entityIds` (payroll), `reportIds` (manager), cached 5 s |
| Context shape | `apps/api/src/tenancy/tenant-context.ts` | `TenantContext { tenantId, userId, roles, employeeId, entityIds, reportIds }` |
| Membership binding | `memberships (tenant_id, user_id, employee_id, entity_id, roles, scopes)` (`0001_platform.sql`, `0040_access_scope.sql`) | The employee binding already exists |
| Tenant administration | `apps/api/src/admin/admin.service.ts` | Binds a user to an employee/entity, revokes sessions, invalidates the scope cache |
| Existing self-service | `apps/web/src/app/self/page.tsx`; `GET /v1/employees/me` (`employees.controller.ts`) | The employee end already exists |

### 1.2 Storage, crypto, documents, jobs

| Thing | Where | What it gives the new features |
|---|---|---|
| S3 documents bucket | `infra/terraform/s3.tf` (`aws_s3_bucket.documents`) | Private, versioned, SSE-KMS with a customer key, lifecycle rules, bucket policy denying a non-`aws:kms` upload |
| IAM | `infra/terraform/iam.tf` | API can read/write `payslips/*`; worker also `exports/*`; rule-packs read. **`documents/*` and `letters/*` are not granted yet** |
| Tenant-scoped object store | `apps/api/src/release/s3-document-store.ts` (`TenantDocumentStore`, `S3DocumentStore`) | The interface is already tenant-scoped; only the key builder (`payslipObjectKey`) hardcodes `payslips/` |
| Identifier encryption | `apps/api/src/common/crypto.ts` (`encryptIdentifier`, `decryptIdentifier`) | AES-256-GCM v1 envelopes, versioned; `employees.aadhaar_ref`/`pan`/`uan`/`esic_ip_number` are already encrypted at rest |
| Existing Aadhaar storage | `db/migrations/0002_workforce.sql`, `0038_encrypt_identifiers.sql`, `employees.service.ts` | The column and the backfill already exist |
| Audit chain | `audit_log` trigger in `0001_platform.sql`; `apps/api/src/audit/audit-log.ts` (`writeAuditLog`) | Hash-chained, append-only; the override and every document download go here |
| Idempotency | `apps/api/src/idempotency/idempotency.service.ts`, `0045_idempotency_keys.sql` | Request-hash replay for retryable mutations; tenant-keyed rows |
| Outbox / job queue | `outbox`, `jobs` (`0001_platform.sql`, `0008_worker_and_outbox_hardening.sql`); `claim_next_job` | Work that must not run in the request (a future verifier poll, file post-processing) |
| Privacy | `privacy_notices`, `privacy_consents`, `privacy_consent_withdrawals`, `privacy_requests` (`0032_privacy.sql`); `apps/api/src/privacy/` | Consent/purpose records before any identity data is shared |
| Feature flags | `tenants.feature_flags`; `apps/api/src/common/feature-flags.ts` | Per-tenant switch for documents/override/cycles |

### 1.3 Documents, money, import

| Thing | Where | What it gives the new features |
|---|---|---|
| Byte-deterministic PDF | `packages/payslip/src/pdf.ts` (PDFKit, pinned creation date, fixed font) | The template for the offer letter and for the payslip logo |
| Payslip model | `packages/payslip/src/model.ts` | `company { name, addressLines, gstin, pan, pfCode, esiCode }` - no logo field yet |
| XLSX reading | `packages/importers/src/xlsx.ts` (`readSheet`, `cellToString`, `sheetToRecords`), `excel.ts` (`importRecords`), `apps/api/src/importers/importers.service.ts` | A real workbook already parses into the same rows as CSV, including attendance (`Date` + `Status`) |
| Attendance import (CSV) | `apps/api/src/attendance/attendance.service.ts` (`importCsv`), `attendance.controller.ts` | Row-level errors, `ON CONFLICT DO NOTHING` |
| Payroll run | `apps/api/src/payroll/payroll.service.ts`, `apps/worker/src/main.ts`, `packages/payroll-runner/`, `packages/payroll-engine/` | The engine reads `attendance_days` for the period; "salary from those dates" already works once the days are in |
| Pre-flight | `apps/api/src/validation/validation.service.ts` | The natural home of a `DOCUMENTS_INCOMPLETE` finding |
| Money | `packages/money`, bigint paise | Every new amount stays paise |

### 1.4 Naming collisions to avoid

- `apps/api/src/onboarding/` and `/onboarding` in the web app are the **tenant setup template**
  feature (`/v1/onboarding/templates`), not employee onboarding. The new modules must be named
  `employee-onboarding` (API) and `/employees/onboarding` or `/self/onboarding` (web).
- `apps/api/src/release/` is payslip delivery, not document release.

---

## 2. Cross-cutting decisions

### 2.1 The principal model (answers (a); everything depends on it)

**Today.** A session resolves to `TenantContext`. The employee binding is read from
`memberships.employee_id` and cached for 5 s. Each controller that serves an employee repeats an
equality check:

```ts
// employees.controller.ts, attendance.controller.ts, leave.controller.ts, payslips.controller.ts
if (ctx.employeeId !== id) requireRoles(ctx, 'hr.view');
```

This is correct today because it is repeated, but it is a convention, not a boundary. One new
controller that forgets the line is a horizontal privilege bug inside the tenant: any employee can
read any colleague's documents.

**Can `entityIds`/`reportIds` express self-service?** No, for three reasons:

1. They are **widening** dimensions (a set of things you may reach); "only myself" is a **narrowing**
   constraint. A set cannot express "exactly one, and no set membership".
2. Both are nullable meaning *unrestricted*. A user bound to no employee and no entity is
   indistinguishable, at the scope level, from an unrestricted administrator. The roles are the only
   separator, and roles are checked per route.
3. `employeeId` is **overloaded**: it is the self anchor *and* the manager anchor (`reportIds` is
   derived from it in `scope.ts`). "Bound to an employee" therefore does not mean "only that
   employee" - it also means "manager of everyone below them".

**Recommended model - a route class plus a second RLS dimension:**

1. **A separate self API surface with no employee id in it.**
   `@Controller('v1/self')` (`apps/api/src/self/self.controller.ts`), guarded by a new
   `SelfPrincipalGuard` at the **class** level. Every route under it resolves the subject from
   `ctx.employeeId`; no route takes `:employeeId`, a query `employeeId`, or a body `employeeId`.
   There is nothing to compare and nothing to forget. A test enumerates the router's route table and
   fails if any route under `v1/self` declares an employee id parameter.
2. **A `principal` discriminant in the context** (a new field, not a rename):
   `actorKind: 'TENANT_USER' | 'EMPLOYEE_SELF'` and `selfEmployeeId: string | null`. It is derived
   server-side: on the self surface the guard sets `selfEmployeeId = ctx.employeeId` and refuses if
   `ctx.employeeId` is null. `employeeId` keeps its current meaning elsewhere (manager anchor).
3. **A transaction-local GUC and an RLS predicate as the second line.**
   `DatabaseService.withSelf(tenantId, employeeId, fn)` sets `app.tenant_id` **and**
   `app.employee_id` (both `set_config(..., true)`). The document policies become:

   `USING (tenant_id = app_current_tenant() AND (app_current_employee() IS NULL OR employee_id = app_current_employee()))`

   An admin transaction leaves `app.employee_id` unset and sees the tenant; a self transaction
   sees exactly one employee even if the service forgets its `WHERE`. The GUC is transaction-local,
   so a pooled connection cannot leak it (the same property the tenant GUC already relies on).
   **This GUC is set only on the self surface** - setting it globally would break a manager reading
   a report's attendance, which is a legitimate widening.

**Why not make the employee a separate role?** The employee is already
`membership(employee_id, roles = [])`. Roles decide *what* a person can do; the binding decides
*whose* record. Adding a `self` role would still need the binding, and would still not stop a
forgotten check.

**Account provisioning is the real prerequisite.** An employee needs a `users` row, a membership,
and a Cognito user. Today the only path is `infra/scripts/create-test-user.ps1` plus
`POST /v1/admin/users` (`bindUser`), and there is no self-signup screen. The design must not pretend
the employee can log in on day one. See §3.1.

### 2.2 The document artifact: where bytes live and how they are protected

- **Bytes** go to the existing documents bucket, under a new prefix: `documents/<tenant>/<employee>/<documentId>/<safeName>`.
  `TenantDocumentStore` is already tenant-scoped; the change is to generalise the key builder
  (`payslipObjectKey` → `tenantObjectKey(tenantId, prefix, name)`, with `payslipObjectKey` kept as a
  wrapper so the existing tests do not change) in `apps/api/src/release/s3-document-store.ts`.
- **IAM** must add `s3:GetObject`/`PutObject` on `documents/*` and `letters/*` for the API task role;
  the worker needs `GetObject` if a job ever reads a document. The bucket policy's
  `aws:kms` requirement and the KMS grant already cover the new prefixes.
- **Lifecycle:** payslips have a lifecycle rule; documents must not silently expire. Either no
  lifecycle rule on `documents/`, or one that is an explicit tenant retention decision. A prefix
  that expires is an evidence that disappears.
- **Encryption at rest:** SSE-KMS (bucket policy) - already the pattern. The DB row holds the key,
  the SHA-256, the content type and the size - never the bytes.
- **In transit:** TLS only (the bucket denies insecure transport).
- **Download:** through the API, not a presigned URL, because every read of an Aadhaar scan should
  be an audited event and a presigned URL is a bearer token that escapes the audit trail. The
  response is `Content-Disposition: attachment`, `X-Content-Type-Options: nosniff`, and
  `Cache-Control: no-store`. (A presigned URL is the alternative if bulk downloads ever matter; then
  the audit row is written at issuance and the limitation - the URL outlives the check - is stated.)

### 2.3 Three different gates - never collapse them

The whole document design is built on keeping these apart:

| Gate | Question | Who answers | Where it is stored |
|---|---|---|---|
| **Presence** | Has the employee uploaded every required document? | The checklist | `employee_documents` rows (derived) |
| **Verification** | Is this Aadhaar/PAN really this person's, per a licensed verifier? | A verifier adapter - **none is configured** | `employee_documents.verification_status` + `document_verification_evidence` |
| **Processing allowed** | May payroll run anyway? | Presence **or** an audited override | The run's gate + `onboarding_overrides` |

A completed checklist is **not** a verified identity. An override is **not** a completed checklist.
The UI must show three separate columns with three separate words.

### 2.3.1 A format check is not verification

A PAN that matches `AAAAA9999A`, or an Aadhaar whose Verhoeff checksum passes, is a **typo check**.
It says the number could exist, not that it belongs to the uploader. It is stored in a separate
field (`format_check`), rendered with its own label ("format looks valid - this is not a
verification"), and it never moves `verification_status`.

### 2.4 Migration discipline

The tree is at **0053** (`0053_release_s3_channel.sql`), not 0052 - the S3 release channel landed
after the brief was written. The next migration is **0054**.

Rules applied throughout:
- An applied migration is never edited.
- **EXPAND** first: add tables/columns/indexes, backfill, keep both shapes, deploy code that reads
  both. **CONTRACT** later: drop the old shape only after a release in which nothing reads it.
- A vocabulary widening is a drop + re-add `NOT VALID` + `VALIDATE` under `lock_timeout` and
  `statement_timeout`, exactly as `0053` does.
- Every new tenant table needs: `tenant_id`, `ENABLE` + `FORCE ROW LEVEL SECURITY`, the
  `tenant_isolation` policy, a `(tenant_id, id)` unique, composite FKs, tenant-leading indexes, and
  a grant to `hrms_app` with no more privilege than needed.
- `db/scripts/verify-rls.mjs` has a hard-coded expected count (`structure.rows.length === 64`, line
  120). Every new table updates that constant and its comment in the same change, or the isolation
  proof fails.

---

## 3. Feature designs

### 3.1 F1 - Employee self-onboarding (documents)

**What exists:** the employee end (`/self`), the S3 bucket and the tenant-scoped store interface,
the encryption helper, the privacy consent tables, and the self binding. No document vault, no
upload endpoint, no checklist.

**Recommended approach.**

- **The requirement catalogue is tenant data, not code.** `document_requirements` rows: a
  `document_type` from a closed list (AADHAAR, PAN, MARKSHEET_10, MARKSHEET_12, BANK_PROOF,
  ADDRESS_PROOF, PASSPORT_PHOTO, QUALIFICATION_OTHER, EXPERIENCE_LETTER, ...), a display name, a
  `required` flag, `retention_months` (nullable = keep until exit), and an `applies_to` (all, or a
  department/entity - keep it to `all` in phase 1).
- **One row per uploaded file, versioned, never overwritten.** A replacement is a new row with
  `supersedes_id`; the old row moves to `SUPERSEDED`. This keeps an auditor's "what did we see at
  the time" answer intact - the same reason bank accounts version rather than update.
- **Upload**: `POST /v1/self/documents` (multipart), on the self surface only. Size cap (10 MB),
  content-type allowlist (PDF/PNG/JPEG), **magic-byte sniffing**, a safe filename, SHA-256 computed
  while streaming. The object is written first, then the row, then the event; an object with no row
  is cleaned by a small reconciliation job (or the row is written `PENDING_UPLOAD` first and
  activated after the put succeeds - the latter is better: no orphan object is ever "the truth").
- **Checklist**: `GET /v1/self/onboarding` returns the requirements, the documents on file, the
  missing ones, and the three statuses of §2.3. `GET /v1/employees/:id/onboarding` is the admin view.
- **Download**: `GET /v1/self/documents/:id` (own only) and `GET /v1/documents/:id` (admin,
  `hr.view`), both audited (`documents.downloaded`, actor, document id - never the filename or the
  number).
- **Events**: `employee_document_events` (append-only) records UPLOADED, SUPERSEDED, VERIFICATION_REQUESTED,
  VERIFICATION_RESULT, WITHDRAWN, DOWNLOADED, RETENTION_APPLIED - so the document's life is a ledger,
  not a mutable status.

**Files touched (new unless marked).**

- `db/migrations/0055_document_vault.sql` (new), `0056_document_verification_evidence.sql` (new)
- `apps/api/src/documents/documents.module.ts`, `documents.controller.ts` (admin), `documents.service.ts`, `document-storage.ts` (new)
- `apps/api/src/self/self.module.ts`, `self.controller.ts`, `self-principal.guard.ts` (new)
- `apps/api/src/tenancy/tenant-context.ts`, `scope.ts`, `tenant.guard.ts` (modified)
- `apps/api/src/db/database.service.ts` (add `withSelf`)
- `apps/api/src/release/s3-document-store.ts` (generalise the key builder)
- `apps/api/src/app.module.ts` (register - one line, per its own instruction)
- `apps/web/src/app/self/onboarding/page.tsx`, `apps/web/src/app/employees/[id]/documents/page.tsx` (new)
- `apps/web/src/components/layout/nav.ts` (one entry)
- `infra/terraform/iam.tf` (`documents/*`, `letters/*`)
- `db/scripts/verify-rls.mjs` (the count and its comment)
- `apps/api/test/documents.integration.test.ts`, `apps/api/test/self-principal.test.ts` (new)

**Schema (columns, not DDL).**

`document_requirements`: `id`, `tenant_id`, `document_type`, `label`, `required bool`,
`applies_to jsonb`, `retention_months int`, `active bool`, `created_by`, `created_at`, `updated_at`.
Unique `(tenant_id, document_type)` where active.

`employee_documents`: `id`, `tenant_id`, `employee_id`, `document_type`, `status`
(`PENDING_UPLOAD | UPLOADED | SUPERSEDED | WITHDRAWN`), `verification_status`
(§4), `format_check`, `s3_key`, `file_name`, `content_type`, `size_bytes`, `sha256`,
`uploaded_by`, `uploaded_at`, `supersedes_id`, `provider_id` (nullable), `verified_at`,
`expires_at`, `created_at`. Unique `(tenant_id, id)`; FK `(tenant_id, employee_id)` → employees;
FK `(tenant_id, supersedes_id)` → `employee_documents(tenant_id, id)`.
Partial unique index on `(tenant_id, employee_id, document_type)` where `status = 'UPLOADED'`.

`employee_document_events`: `id bigint identity`, `tenant_id`, `document_id`, `employee_id`,
`event`, `detail jsonb`, `actor_id`, `recorded_at`. Append-only trigger.

**RBAC and tenancy.** Self routes: any authenticated principal bound to an employee (the guard
requires `selfEmployeeId`). Admin routes: `hr.view` to read, `hr.write` to change requirements; an
entity-bound payroll manager must **not** read another entity's employee documents - apply the same
entity scope the payroll uses, or restrict documents to unrestricted `hr.*` in phase 1 (simpler and
safer). RLS on both tables; the self transaction carries `app.employee_id`.

**Consent.** Before the first upload of an Aadhaar/PAN document, show the tenant's privacy notice
and record a `privacy_consents` row (purpose `EMPLOYEE_DOCUMENT_COLLECTION`, notice version). The
DPDP employment ground (s.7(i)) is a legitimate use for which consent is not the ground - but
telling the employee what is collected and why is still the right behaviour, and Aadhaar s.29(3)
independently requires the purpose to be given in writing before identity information is used or
disclosed - see §5(b).

**Risks.**
- A file that is not what it says: magic-byte check, extension allowlist, never render inline.
- No antivirus exists in this stack. A malicious PDF is a real risk. Mitigation: store, never
  execute; serve as attachment; consider ClamAV in the worker later (not in this design).
- Orphan objects, and objects that outlive their rows: write the row first, activate after; a
  reconciliation job; retention through the privacy erasure path (extend the existing
  `privacy_purge_employee_biometric` pattern with a documented document-erasure decision - payroll
  records are kept, documents may be erased).
- A wrong employee uploads someone else's Aadhaar: undetectable without a verifier. Say so.
- The image of an Aadhaar card **contains the full number**, so "we do not store the Aadhaar
  number" is true of the columns, not of the object. Say that too.

**Honest limitations.** No OCR, no fraud detection, no identity proof. A document on file proves
that *a file was uploaded by a session bound to that employee* - nothing more. That is exactly why
the verification seam exists.

**Account provisioning.** Options, in order of honesty:
1. **Admin invites** (recommended): a `POST /v1/admin/employees/:id/invite` that creates the
   `users` row and the `memberships` row (`employee_id`, no roles) and asks Cognito to create the
   user (`AdminCreateUser` needs `cognito-idp:*` on the API task role, or the invite is done by
   `infra/scripts/create-test-user.ps1` until then). The employee signs in through the existing
   hosted UI.
2. Sign-up through the hosted UI: **cannot work as-is**, because a self-signed-up Cognito user has
   no tenant claim and no membership, and the guard would resolve no tenant. It would need an invite
   code carrying the tenant - a new credential kind, and more risk than it is worth.
Until one exists: self-onboarding is usable only for employees an admin has created an account
for. This is the feature's real blocker, and it is a product decision, not a document one.

**BUILT (2026-12-21).** Option 2's blocker is now gone, and the way it is gone is option 1 with the
account bound by the EMPLOYEE rather than by the administrator:

- `employee_invites` (0064): a one-time code, 120 bits, hashed at rest with a keyed HMAC, bound to
  ONE employee of ONE tenant by a composite foreign key, expiring, single use, and never edited.
- `POST /v1/auth/join`: the employee types the code; it never travels in a URL - it is hashed and
  attached to the pending sign-in request that the OAuth state already protects.
- The callback completes the redemption: the identity has come back from Cognito, and the invite
  says which employee and which tenant it is bound to. **The redeemer never chooses the employee**,
  and an account already bound to another employee is refused and audited.
- The tenant's own switch (`employee_self_signup`) refuses the redemption for one tenant without
  touching the pool.
- Turning self sign-up ON in the pool is an **operator decision** and is written down in
  `docs/RUNBOOKS.md` §5 - the product never calls AWS to change it.

---

### 3.2 F2 - The verification seam

The full specification is §4. The short version: an `IdentityVerifier` interface, a
`NoopVerifier` that is the only adapter, a status vocabulary whose `VERIFIED` value the database
refuses unless a real `provider_id` wrote it, and a UI that says *unverified* by default.

---

### 3.3 F3 - Payroll assignment after onboarding, and the offer letter

**What exists:** salary versions (`POST /v1/employees/:id/salary-versions`, ChangeSet semantics),
bank accounts with maker-checker, statutory flags, the payroll engine (pure, callable from the
API), and the deterministic PDF renderer.

**Payroll assignment.** There is no new payroll concept to invent: an employee is on the payroll
when they have a salary version effective in the period, a primary bank account, attendance, and
statutory flags. The missing piece is a **workflow decision** that says onboarding is complete (or
overridden). Recommend:

- `onboarding_completions` (append-only): `id`, `tenant_id`, `employee_id`, `decided_by`,
  `decided_at`, `decision` (`COMPLETED | OVERRIDDEN`), `override_id` (nullable), `checklist_snapshot jsonb`.
  It is a record, not a mutable status - the checklist itself is derived, so it cannot drift.
- The admin action `POST /v1/employees/:id/onboarding/complete` refuses unless every required
  document is present, **or** an override exists; it then offers the existing salary-version form.
- Do not add an "employee status" enum. `employees.status` already exists and means the employment
  lifecycle.

**Offer letter.**

- **Template**: `letter_templates` per tenant (`id, tenant_id, name, kind ('OFFER'), body jsonb,
  version, status, created_by, approved_by, created_at`). The body is a **structured** template -
  named sections and placeholders - never raw HTML from the tenant. Rendering escapes with the
  existing `escapeHtml` (`packages/payslip/src/html.ts`).
- **Numbers are computed, not typed.** The service assembles a one-employee snapshot from the
  proposed salary version (the same `assembleSnapshots` in `packages/payroll-runner/src/assembler.ts`,
  or an explicit snapshot) and calls `computePayrollRun` with the tenant's rule packs and policy.
  The letter's compensation table is the engine's own lines - so the offer and the first payslip
  cannot disagree about what a component is. Annual CTC, monthly gross and employer contributions
  all come from that result. The letter stores the result hash and the salary version id it was
  derived from.
- **Rendering**: a new `packages/letters` (`model.ts`, `pdf.ts`, `html.ts`, `index.ts`) modelled on
  `packages/payslip`: PDFKit, the same Noto font asset (copy or share it), the same pinned creation
  date, byte-identical for the same model. The offer letter is not a payslip; do not overload the
  payslip package with a second document type.
- **Storage**: `letters/<tenant>/<employee>/<letterId>.pdf` in the documents bucket (IAM), the
  SHA-256 in the row, and `employee_letters` (`id, tenant_id, employee_id, kind, template_id,
  template_version, salary_version_id, s3_key, sha256, status, generated_by, generated_at,
  accepted_at, esigned_at, provider_id`).
- **Signature**: see §5(e). Statuses `GENERATED → ACKNOWLEDGED → ESIGNED` where only a provider can
  produce `ESIGNED`. The acceptance is `letter_acceptances` (append-only): actor, typed name,
  document hash, timestamp, request id, IP/user agent (optional; if stored, it is personal data -
  keep it minimal).
- **Employee end**: `GET /v1/self/letters/:id` (PDF), `POST /v1/self/letters/:id/accept`. The self
  guard applies; the letter id is checked against `employee_id = selfEmployeeId`.

**Files touched.**

- `db/migrations/0058_offer_letters.sql` (new)
- `packages/letters/src/*` (new), `packages/letters/package.json`
- `apps/api/src/letters/letters.module.ts`, `letters.controller.ts`, `letters.service.ts`,
  `esign/esign-provider.ts`, `esign/noop-esign.ts` (new)
- `apps/api/src/self/self.controller.ts` (the two employee routes)
- `apps/api/src/app.module.ts`
- `apps/web/src/app/employees/[id]/letters/page.tsx`, `apps/web/src/app/self/letters/page.tsx`
- `infra/terraform/iam.tf` (`letters/*`)

**Schema.** `letter_templates`, `employee_letters`, `letter_acceptances`, `esign_events`
(append-only, provider refs only). All standard RLS + composite FKs.

**RBAC/tenancy.** Template write: `hr.write` (and a maker-checker if the offer text is legally
binding - recommend the existing `maker_checker_requests` pattern for template approval: a template
that changes what the company offers is exactly what two actors are for). Letter generate:
`hr.write` + `payroll.view`; accept: self only.

**Risks and limitations.** The offer letter's numbers come from the salary version *at generation
time*; a later revision does not rewrite an issued letter (by design - it is a versioned artifact).
The letter is not a substitute for a signed contract. Without an eSign provider, the acceptance is
evidence of assent, not a statutory signature. The employee may not have an account yet (§3.1).

---

### 3.4 F4 - Attendance from an Excel file, and salary from those dates

**What exists.** Two paths already:
- `POST /v1/attendance/import` (`attendance.controller.ts`) accepts **CSV only** (a string or a
  multipart file decoded as UTF-8).
- `POST /v1/importers/xlsx` (`importers.controller.ts`) accepts a real workbook and
  `packages/importers/src/excel.ts` turns `Date` + `Status` rows into attendance days, which
  `importers.service.ts` writes to `attendance_days`.

And the payroll engine already reads `attendance_days` for the period
(`packages/payroll-runner/src/assembler.ts`), so "salary generated from those dates" is the
existing payroll run. **Do not rebuild it.**

**Recommended approach - the smallest gap:**

1. **An attendance-only workbook endpoint** `POST /v1/attendance/import/xlsx` that reuses
   `readSheet` + `sheetToRecords` + the existing validation in `attendance.service.ts`. Why not
   just use `/v1/importers/xlsx`? Because that importer **creates employees** from any row with an
   unknown code (`importers.service.ts`, the employee insert loop). A typo in an attendance sheet
   would create a phantom employee. An attendance file must resolve codes strictly and refuse
   unknown ones, as `attendance.service.ts` already does.
2. **Make the attendance import an upsert, not `DO NOTHING`.** A corrected cell is currently
   silently skipped. Locked days are already protected in SQL (`0020/0021`), so an upsert is safe;
   write an `attendance_days` change into the audit log when a value actually changes.
3. **A template and a coverage report.** The template (columns `employee_code, date, status,
   worked_minutes, ot_minutes, first_in, last_out`) is served as a workbook; the import response
   reports, per employee, days in the file, days expected for the period, and the missing dates -
   the same facts the pre-flight would report as `ATTENDANCE_DAY_MISMATCH`.
4. **The salary link is already there.** After the import, `POST /v1/payroll/runs` with the period
   computes from the days. Add one pre-flight finding: `ATTENDANCE_NOT_COVERING_PERIOD` already
   exists as `ATTENDANCE_DAY_MISMATCH`; extend its message with the exact missing dates.

**Files touched.** `apps/api/src/attendance/attendance.controller.ts`,
`attendance.service.ts`, `apps/web/src/app/attendance/import/page.tsx`,
`packages/importers/src/xlsx.ts` (reuse only), `apps/api/src/validation/validation.service.ts`
(message), `apps/api/test/attendance-xlsx.integration.test.ts` (new).

**Schema.** None. This is the point - the capability mostly exists.

**RBAC/tenancy.** `hr.write` (import), `hr.view` (coverage), entity scope as today.

**Risks.** Status vocabulary must be the engine's exact `DayStatus` (`PRESENT | HALF_DAY | ABSENT |
WEEKLY_OFF | HOLIDAY | PAID_LEAVE | LOP_LEAVE | ON_DUTY | WFH | MATERNITY`); a workbook with
"Present " or "P" is a row error, not a guess. Duplicate dates per employee: last wins or refuse -
refuse is better (a duplicate is an operator mistake). A locked period refuses the write, with the
dates named.

**Honest limitation.** Excel is a file format, not a source of truth. The import cannot know whether
the sheet is right; the day grid and the pre-flight are how a human checks it.

---

### 3.5 F5 - Variable salary periods (20th-to-20th, 30th-to-30th)

This is the heaviest feature. Read §5(c) for the full reasoning; the design decision is here.

**What exists.** The API already accepts arbitrary `periodStart`/`periodEnd` on every run and
preview. What is actually calendar-month-locked is everything downstream:

- `payroll_periods` has `UNIQUE (tenant_id, year, month)` (`0004_payroll.sql`, line 51), and both
  writers derive `year/month` from **periodStart** and upsert with
  `ON CONFLICT (tenant_id, year, month) DO UPDATE SET start_date/end_date`
  (`payroll.service.ts` `resolvePeriod`, `apps/worker/src/main.ts`).
- `payroll_runs_active_uq` is keyed by `period_id` (`0014`).
- The payslip label is `MONTHS[month-1] year` (`payslip.service.ts`).
- Loan instalments match `to_char(due_date,'YYYY-MM') = to_char(periodStart,'YYYY-MM')` (assembler
  and the approval).
- The ECR/PT/ESI exports take the period's start/end and file one statutory month.
- The UI period selector is `YYYY-MM` (`PeriodContext.tsx`, `TopBar.tsx`).

**Two models - decide which one the owner means:**

- **A. Payment cycle (this design).** The salary period itself is 20 Dec - 19 Jan; the payslip,
  bank file and payment follow it.
- **B. Attendance cutoff.** The salary period stays the calendar month; attendance is cut off on
  the 20th (or the previous month's 21st-20th window). This is what many Indian payroll teams
  actually mean by "our cycle is 20th to 20th", and it is **dramatically cheaper**: no period
  identity change, no statutory split, no ECR problem - only an attendance window and a pay date.

**Recommendation: confirm which one is meant before building.** If it is B, the whole feature is a
`cycle` config plus an attendance-window helper, one migration, no engine change. If it is A, do
the following.

**Model for A - explicit period rows are the source of truth; the anchor only generates them.**

- `payroll_cycles`: `id`, `tenant_id`, `anchor_day int CHECK 1..31`, `cycle_kind`
  (`CALENDAR_MONTH | ANCHOR_DAY`), `effective_from date`, `effective_to date`, `created_by`,
  `created_at`. Effective-dated, so a cycle change is a new row, not an edit.
- `payroll_periods` gains `period_key text` (`start/end`), `label text`, `cycle_id uuid`
  (nullable), and later `statutory_month` semantics. `year/month` stay as the **start-month label**
  (and become nullable in the contract phase).
- **Generation** (an admin action, or the first run): from the cycle, produce the period rows. The
  next start is `anchor_day` clamped to the month's length (anchor 31 → 28/29 Feb, anchor 30 → 28
  Feb); the end is `next start - 1 day`.
- A cycle change creates a **transition period** (e.g. 1-19 Dec) that must be its own row.

**EXPAND/CONTRACT.**

- `0059_payroll_cycle_expand.sql` (EXPAND): create `payroll_cycles`; add `period_key`, `label`,
  `cycle_id` to `payroll_periods`; backfill `period_key = start_date || '/' || end_date`; create
  `UNIQUE (tenant_id, period_key)`. The old `(tenant_id, year, month)` unique stays.
- Deploy code that upserts on `period_key` and still writes `year/month` (dual write).
- `0060_payroll_cycle_contract.sql` (CONTRACT, a later release): drop the `(tenant_id, year, month)`
  unique constraint (Postgres named it `payroll_periods_tenant_id_year_month_key`); optionally make
  `year/month` nullable and rename them `label_year/label_month`. Only after nothing reads them for
  identity.

Between 0059 and 0060 the features must stay dark for a tenant whose cycle is not calendar
(see §5(c) - the transition period collides with the old unique). A tenant feature flag
`variable_pay_cycle` is enabled only after 0060.

**Files touched.** `apps/api/src/payroll/payroll.service.ts` (`resolvePeriod`, run listing by
period), `apps/worker/src/main.ts` (period creation), `apps/api/src/payslips/payslip.service.ts`
(label), `packages/payroll-runner/src/assembler.ts` (loan month), `packages/payroll-engine/src/period.ts`
(short-period proration), `apps/api/src/exports/exports.service.ts` + `export-builders.ts` (wage
month), `apps/api/src/reference/` or a new `payroll-cycles` module (cycle CRUD),
`apps/web/src/components/layout/PeriodContext.tsx`, `TopBar.tsx`,
`apps/web/src/app/setup/` (cycle configuration page), `apps/api/src/admin/admin.controller.ts`
(if the cycle is an admin setting).

**RBAC/tenancy.** Cycle configuration: `hr.write` + unrestricted scope (it changes every run).
Reading a period: any payroll user. The new table gets standard RLS.

**Risks and honest limitations.** See §5(c) - the statutory exports are the real blocker: a single
run on a 20-20 period cannot produce correct monthly ECR/PT/ESI contributions, and the engine's
rounding and caps are not linear, so a pro-rata split is wrong. Until a per-wage-month allocation
exists, the design should **refuse** the statutory export for a straddling period with a message
naming the two wage months, rather than emit a wrong file. That is consistent with the product's
existing "refuse rather than guess" stance (`docs/ALGORITHMS.md` unencoded states).

---

### 3.6 F6 - The company logo on the admin and the employee end

**What exists.** Nothing: no branding column, no logo in the payslip model. `Sidebar.tsx` and
`TopBar.tsx` hardcode the text "HRMS"; `AppShell.tsx` shows the tenant id (dev) or "Tenant".

**Recommended approach.**

- `tenant_branding`: `tenant_id` PK/FK, `display_name text`, `logo bytea`, `logo_content_type`
  (`image/png | image/jpeg`), `logo_sha256`, `logo_width/height`, `updated_by`, `updated_at`.
  Why the database and not S3: the logo is small (cap 200 KB), needed inline in every PDF and every
  page, and must be transactional with its metadata. S3 would add IAM, CORS and a network hop for
  no benefit. (If the owner prefers one storage story, put it under `branding/` and say so - the
  trade-off is written here.)
- API: `GET /v1/branding` (any authenticated principal - the admin and the employee both need it),
  `PUT /v1/branding` (`hr.write` + unrestricted), `DELETE /v1/branding/logo`.
- Web: `apps/web/src/hooks/useBranding.ts`; `AppShell.tsx` provides it; `Sidebar.tsx` and
  `TopBar.tsx` render `<BrandMark />` (logo + display name) instead of the hardcoded string. Because
  the admin and the employee use the **same shell**, one provider covers both ends. The `/self`
  page and the payslip pages get the same mark.
- PDFs: `PayslipInput.company` gains `logoPng?: Buffer` (and `logoContentType`), rendered in
  `packages/payslip/src/pdf.ts` with `sheet.image(...)` and in `html.ts` as a data URI. The offer
  letter's model gets the same field. The PDF stays byte-deterministic: the same logo bytes produce
  the same file; the tests pin a fixture logo and its hash.
- The login page has no tenant context (the user has not signed in), so it cannot show the tenant's
  logo. It shows the platform name. Say so; do not fake it.

**Files touched.** `db/migrations/0054_tenant_branding.sql`, `apps/api/src/branding/branding.module.ts`
+ `branding.controller.ts` + `branding.service.ts`, `apps/api/src/app.module.ts`,
`packages/payslip/src/model.ts` + `pdf.ts` + `html.ts`, `apps/api/src/payslips/payslip.service.ts`,
`packages/letters/src/model.ts` + `pdf.ts`, `apps/web/src/components/layout/*`,
`apps/web/src/hooks/useBranding.ts`, `db/scripts/verify-rls.mjs`.

**RBAC/tenancy.** Read: any principal in the tenant. Write: `hr.write`, unrestricted, audited. RLS
standard.

**Risks.** An image is an attack surface: validate magic bytes, decode dimensions (a 200 KB file can
claim 100000×100000 and exhaust memory in PDFKit), re-encode server-side if possible. SVG must be
refused (it carries script). Cache the branding per tenant with an explicit invalidation on write
(the existing tenant cache pattern: keyed by tenant, invalidated on publish).

**Honest limitation.** A logo is not a letterhead: it has no legal effect. On the employee end it
appears after sign-in only.

---

### 3.7 F7 - The audited admin override

**What exists.** The run's financial gates (`payroll.service.ts` approval/lock), the pre-flight
findings (`validation.service.ts`), the hash-chained audit log, and the `manifest` column on
`payroll_runs` (`0014`). There is **no document gate today** - so the override needs a gate to
override.

**Recommended approach.**

1. **The gate** is a new pre-flight finding and a run-level blocker: `DOCUMENTS_INCOMPLETE`
   (BLOCKER) for every employee whose required documents are not all present. The check runs in
   `validation.service.ts` (pre-flight) and in the run creation path
   (`payroll.service.ts`, and the worker's own run creation in `apps/worker/src/main.ts` if it can
   still create runs directly - better: one shared helper so the two cannot drift). It must be a
   tenant-scoped read under RLS; a `security_invoker` view over the checklist keeps it one query.
2. **The override** is an append-only domain row **and** an audit row in the same transaction:

   `onboarding_overrides`: `id`, `tenant_id`, `employee_id`, `period_id` (nullable - scope it to a
   period), `decision` (`ALLOW_PAYROLL`), `missing_snapshot jsonb` (the exact requirement ids,
   document ids and statuses at that moment), `reason text NOT NULL CHECK (length >= 10)`,
   `actor_id`, `created_at`, `expires_at`, `revoked_at`, `revoked_by`, `revocation_reason`,
   `run_id` (nullable, set when consumed).

   `writeAuditLog(client, { action: 'onboarding.override.granted', entity: 'employee',
   entityId, before: { checklist }, after: { overrideId, reason, missing } })` in the **same**
   transaction.

3. **The gate resolves**: a missing requirement is excused only by a non-revoked, unexpired override
   for that employee (and period, if scoped) granted **before** the run is created. The override ids
   go into the run's `manifest` jsonb, so the frozen run carries its own evidence. A late override
   does not retro-excuse a run: it must be re-run, or the approval records it as a post-hoc note
   (and then it is not part of the frozen manifest - decide one and say it).
4. **Surfacing - so it can never be mistaken for verification:**
   - the run summary returns `overrides: [{ employeeCode, overrideId, actor, reason, grantedAt, missing: [...] }]`;
   - the run page shows a red banner "N employee(s) processed under an admin override", expandable to the reasons;
   - the pre-flight shows the override as a **WARNING** with its id, never as a resolved finding;
   - the approval requires an explicit acknowledgement of each override (the existing
     `acknowledgedWarnings` machinery is the precedent), stored on the run;
   - the documents screen shows the two facts in two columns: `Document status: NOT VERIFIED` and
     `Processing: allowed by override (actor, date, reason)`.
5. **Never write to the document status.** The override table and the documents table are
   different tables; the service for the override has no update path to `employee_documents`
   (and no grant beyond INSERT on the override table). A DB-level check does the rest:
   `verification_status = 'VERIFIED'` requires a provider (§4).

**Files touched.** `db/migrations/0057_onboarding_override.sql`, `apps/api/src/employee-onboarding/`
(`employee-onboarding.module.ts`, `override.controller.ts`, `override.service.ts`,
`readiness.service.ts`), `apps/api/src/payroll/payroll.service.ts` (gate + manifest + summary),
`apps/worker/src/main.ts` (gate if it creates runs), `apps/api/src/validation/validation.service.ts`,
`apps/web/src/app/payroll/runs/[id]/page.tsx` (banner), `apps/web/src/app/employees/[id]/documents/page.tsx`,
`apps/api/test/override.integration.test.ts`.

**RBAC/tenancy.** Recommend: `hr.write` **and** `payroll.run`, unrestricted scope for the entity
(or the same entity scope as the run), and an explicit reason. Do not let a self-bound employee
grant their own override - the guard's `selfEmployeeId` must be null on this route (the
`requireAdmin` pattern in `admin.service.ts` is the precedent). Audit the refusal like the payroll
does (`ACCESS_DENIED:` rows).

**Risks.** An override becomes a habit: add a report of overrides per tenant per period, and an
expiry (one period) so it is not permanent. A reason like "urgent" is not defensible: enforce a
minimum length, show a hint, and store the actor and the snapshot so the claim can be checked.

**Honest limitation.** An override is an authorisation decision, not a verification. It cannot make
a missing Aadhaar exist, and the payslip it produces carries no compliance claim.

---

## 4. The verification seam in full

### 4.1 The interface (TypeScript signature, not an implementation)

```ts
// apps/api/src/verification/identity-verifier.ts
export type VerifiableDocument = 'AADHAAR' | 'PAN';

export interface IdentityVerificationRequest {
  tenantId: string;
  employeeId: string;
  documentId: string;
  documentType: VerifiableDocument;
  /** Only if the tenant stored it, and only after a recorded consent/purpose. */
  identifier: { kind: VerifiableDocument; value: string } | null;
  documentObject: { key: string; sha256: string; contentType: string };
  consentRef: string;
}

export type VerificationOutcome =
  | { status: 'NOT_VERIFIED'; reason: 'NO_VERIFIER_CONFIGURED' | 'UNSUPPORTED_DOCUMENT_TYPE' }
  | { status: 'PENDING'; providerRef: string }
  | { status: 'VERIFIED'; providerId: string; providerRef: string; method: string;
      verifiedAt: string; evidenceRef: string }
  | { status: 'FAILED'; providerId: string; reason: string }
  | { status: 'INCONCLUSIVE'; providerId: string; reason: string };

export interface IdentityVerifier {
  /** 'none' for the default. A VERIFIED outcome cannot name it (the DB refuses). */
  readonly providerId: string;
  readonly supports: ReadonlyArray<VerifiableDocument>;
  verify(request: IdentityVerificationRequest): Promise<VerificationOutcome>;
  /** For async providers; the default never has a reference to poll. */
  poll?(providerRef: string): Promise<VerificationOutcome>;
}
```

### 4.2 The default adapter

```ts
// apps/api/src/verification/noop-verifier.ts
export class NoopVerifier implements IdentityVerifier {
  readonly providerId = 'none';
  readonly supports = [] as const; // it supports nothing, because it verifies nothing
  async verify(): Promise<VerificationOutcome> {
    return { status: 'NOT_VERIFIED', reason: 'NO_VERIFIER_CONFIGURED' };
  }
}
```

It has no field that could hold a result, no network client, and no branch that returns
`VERIFIED` or `PENDING`. It is the only adapter in the tree.

### 4.3 The states

| State | Meaning | Who may write it |
|---|---|---|
| `NOT_VERIFIED` | No verifier looked at it (the default for every document) | The system, on upload |
| `PENDING` | A configured provider accepted a request and has not answered | Only a provider adapter with a reference |
| `VERIFIED` | A licensed provider said the identity matches | Only a provider adapter, with `provider_id` |
| `FAILED` | A provider answered "does not match" | Only a provider adapter |
| `INCONCLUSIVE` | A provider could not decide | Only a provider adapter |
| `EXPIRED` | A `VERIFIED` result older than its evidence validity | A scheduled job |

Separate field, never a state: `format_check` = `NOT_CHECKED | WELL_FORMED | MALFORMED`, labelled
"format check - not a verification".

### 4.4 The three locks that make the seam incapable of lying

1. **Type level.** `VERIFIED` carries `providerId` and `evidenceRef` in the type. The
   `NoopVerifier` cannot construct it - it has no provider id and returns a constant.
2. **Database level.** On `employee_documents`:
   `CHECK (verification_status <> 'VERIFIED' OR (provider_id IS NOT NULL AND provider_id <> 'none'))`,
   and `document_verification_evidence` has `provider_id text NOT NULL` with a CHECK excluding
   `'none'`. Even a buggy service cannot persist a verified row from the noop.
3. **UI level.** One `VerificationBadge` component maps the state to a label; the only branch that
   renders a positive mark requires `providerId` and a `verifiedAt`. A unit test asserts that for
   every state the noop can produce, the badge text does not match `/verified/i` except
   `NOT VERIFIED`. Another test proves `NoopVerifier.verify` never returns `VERIFIED` for any input
   (a small property test).

### 4.5 The injection point

- A Nest provider token `IDENTITY_VERIFIER` in `apps/api/src/verification/verification.module.ts`:
  `{ provide: IDENTITY_VERIFIER, useClass: NoopVerifier }` unless
  `IDENTITY_VERIFIER_PROVIDER` names a registered adapter.
- A licensed provider arrives as `apps/api/src/verification/providers/<provider>.ts` implementing
  the interface, registered in a map, with its credentials from the environment/Secrets Manager.
  Nothing in the documents module, the UI or the schema changes.
- If the provider is asynchronous, its `poll` runs from a job (`jobs` queue
  `documents.verify`, claimed by `claim_next_job` in the worker) and writes the outcome through the
  same service. If it pushes, a webhook controller with a signature check enqueues the same job. The
  default adapter creates no job.
- A request that leaves the building must first have a `privacy_consents` row (purpose
  `AADHAAR_VERIFICATION` / `PAN_VERIFICATION`) - Aadhaar Act s.29(3) requires the purpose to be
  told in writing; the consent reference is part of the request type so it cannot be forgotten.

### 4.6 What the UI must say

- Default, every document: `Unverified - no verification service is configured`.
- After an upload: `Uploaded 21 Dec 2026 - not verified`.
- Format check: `Format looks valid - this is not a verification` (a separate muted line).
- If a provider ever exists: `Pending with <provider>`, `Verified by <provider> on <date>`, or
  `Verification failed: <reason>`.
- The checklist header: `Documents on file: 4 of 6. Identity verification: not available.` Never a
  single "Complete" badge that could be read as "verified".

---

## 5. The hard questions

### (a) Employee self-service identity

**Answer:** the current `entityIds`/`reportIds` model cannot express it. `entityIds` is a set of
legal entities and `reportIds` a set of direct reports - both are *widening* sets, both nullable
meaning *unrestricted*, and both independent of "only myself". `employeeId` is the closest thing,
but it is overloaded as the manager anchor, and its enforcement is a per-controller equality check
that a new controller can omit.

**What to add instead** (§2.1): (1) a self API surface that carries no employee id, guarded at the
controller level by `SelfPrincipalGuard`, so there is nothing to compare and nothing to forget;
(2) an explicit `actorKind`/`selfEmployeeId` in `TenantContext`; (3) a `withSelf` transaction that sets
`app.employee_id` alongside `app.tenant_id`, and RLS policies on the sensitive tables that AND the
self predicate, so a service bug cannot read a colleague's documents. The dimension is "principal",
not a new member of the existing scope set.

**Why it matters more than it looks.** Horizontal privilege bugs inside a tenant are invisible to
the RLS proof (which tests tenant A vs tenant B, not employee A vs employee B). The test harness
must add an employee-A-vs-employee-B check to `verify-rls.mjs` or to the integration tests - the
same shape as the existing two-tenant proof, one level down.

**Limits.** The binding lives in `memberships.employee_id` and is cached 5 s; the admin API
invalidates it, so a change through the product is immediate, a change by SQL is not. A session is
the credential: a terminated employee keeps it until it is revoked or expires (8 h), which is why
`admin.deleteUser` revokes sessions.

### (b) Aadhaar and PAN storage

**What the law requires (verified, §9):**

- **Aadhaar Act 2016, s.29(1):** core biometric information may never be shared with anyone for any
  reason, nor used for anything but Aadhaar generation and authentication. (We store no biometrics;
  a document scan is not core biometric information, but a photo on an Aadhaar card is a photograph
  - keep it encrypted and restricted.)
- **s.29(2):** identity information other than core biometrics may be shared only in accordance with
  the Act and its regulations.
- **s.29(3)** (substituted by the 2019 amendment): a requesting entity or offline-verification-seeking
  entity may use or disclose identity information only for the purposes informed **in writing** to
  the individual, in clear and precise language.
- **s.29(4):** no Aadhaar number, demographic information or photograph may be published, displayed
  or posted publicly, except as the regulations allow.
- **s.28:** security and confidentiality obligations. **s.30:** biometric information is deemed
  "sensitive personal information" under the IT Act.
- **Puttaswamy (2018):** the Act upheld; the part of s.57 that let bodies corporate and individuals
  seek Aadhaar authentication was held unconstitutional; Aadhaar-PAN linking under s.139AA of the
  Income-tax Act 1961 was upheld. Consequence: an employer cannot simply call Aadhaar authentication
  under a private contract. A verifier for the owner would have to be a licensed KUA/AUA/Sub-KUA
  with a law-backed purpose, or use offline verification - the owner's research, not ours.
- **UIDAI ADV circulars:** entities that store Aadhaar numbers for authentication/eKYC must keep
  them in an Aadhaar Data Vault with HSM-held keys. The 2025 circular/FAQ are about *requesting
  entities*; a secondary source (a Khaitan note) reads them as not applying to an employer that
  collects employee Aadhaar for internal HR purposes without sending it to UIDAI. **That reading is
  secondary - see §8.**
- **Aadhaar (Authentication and Offline Verification) Regulations 2021:** for physical forms and
  photocopies, the first 8 digits must be redacted before storing the copy; storing an Aadhaar
  number for non-authentication purposes needs the Authority's specific permission and an agreement
  (that paragraph addresses requesting entities - see §8).
- **DPDP Act 2023:** s.4 (process only with consent or a legitimate use), s.5 (notice), s.7(i)
  (employment is a legitimate use - no consent needed for that processing), s.8(5) (reasonable
  security safeguards), s.8(6) (intimate a breach to the Board and each affected Data Principal),
  s.8(7) (erase when the purpose ends or consent is withdrawn, unless a law requires retention).
  The Rules (G.S.R. 846(E)) add Rule 7 (breach intimation: without delay, and a detailed report
  within 72 hours) and Rule 8 (retention: s.8(7) plus a one-year floor for data and logs; the
  three-year Third Schedule clock applies only to very large e-commerce, gaming and social media).
  The substantive Act sections and Rules 3, 5-16, 22-23 commence on 13 May 2027 (G.S.R. 843(E),
  Rule 1). Design for them now; the duty is not yet in force.

**Recommendation - do not store the full number in a business column.**

| Field | Aadhaar | PAN |
|---|---|---|
| Display | `XXXX XXXX 1234` (last 4) | `XXXXX1234X` (masked) |
| Matching | keyed HMAC-SHA-256 with a server-side pepper (not a plain hash: 12 digits is brute-forceable) | keyed HMAC if a match key is needed |
| Recoverable value | only if a future verifier needs it: a separate vault table, `encryptIdentifier` v1 envelope, no general SELECT grant | keep `employees.pan` encrypted (it already is) - it is needed for 24Q/Form 16 |
| The document itself | S3 SSE-KMS, `documents/` prefix, admin download audited, never inline-rendered | same |
| Never | logs, audit before/after, outbox payloads, error messages | same |

The Aadhaar scan **contains the number**, so be precise: the database columns hold no full number;
the object does, encrypted and access-controlled. If that is unacceptable, the requirement must be
"last 4 + the document", or a redacted derivative - image redaction is unreliable and must not be
claimed.

**Why not keep the full number in `employees.aadhaar_ref`?** It already exists and is encrypted.
Keep it for existing rows, but the new document flow should not write it: minimization is the
defensible default, and the DPDP erasure duty is easier when the number is not in three places.

### (c) Variable pay cycles

**Cleanest model:** explicit period rows as the source of truth, with a per-tenant, effective-dated
**anchor** that only *generates* them. Reasons: an anchor alone cannot express a cycle change, a
one-off shift, a skipped period, or the transition period; and the API already accepts explicit
boundaries on every run. The anchor is a convenience, the period row is the identity.

**What breaks, concretely:**

1. **The period upsert rewrites history.** `payroll.service.ts` `resolvePeriod` and
   `apps/worker/src/main.ts` do `INSERT ... ON CONFLICT (tenant_id, year, month) DO UPDATE SET
   start_date, end_date`. After a cycle change, two different periods start in the same calendar
   month (e.g. the last calendar period 1-31 Dec and the first 20-20 period 20 Dec-19 Jan). The
   second upsert **rewrites the dates of the first row**, which a locked run may reference. This is
   the most dangerous break: silent, and it corrupts an existing period.
2. **One run per period_id.** `payroll_runs_active_uq` is `(tenant_id, period_id, entity_id,
   run_kind)` (`0014`). Two cycles sharing one period row means one run blocks the other.
3. **Idempotency is fine.** The run request hash (`runRequestHash`) already includes the exact
   `periodStart`/`periodEnd` and the entity and run kind, and the generic `Idempotency-Key` body hash
   includes the dates. No change is needed - the danger is only `period_id` identity.
4. **Proration.** The default policy is `lopModel: 'FIXED_DIVISOR', lopDivisor: 30`
   (`payroll.service.ts` and `apps/worker/src/main.ts`), so
   `factor = 1 - effectiveLopDays/30` where `effectiveLopDays = absent + lopLeave + 0.5*half +
   daysOutsideService` (`packages/payroll-engine/src/period.ts`). **This is not the brief's
   `(30 - 2*absent - half)/30`**: the brief's formula would charge a full absence twice (2/30 per
   absent day), while the engine charges one absent day as 1/30 and a half day as 0.5/30. The
   difference is material - do not "fix" the engine to match the brief without an SME decision.
   `daysInPeriod` is the real inclusive length. Two consequences: a full 20 Dec-19 Jan period
   (31 days) pays a full month's salary - correct for a monthly rate; and a **short transition
   period** (say 1-19 Dec, 19 days) with no absence also pays a **full month** - overpaying by
   about a third. The engine has no "this period is not a month" input. It needs one (a policy
   option, e.g. a `periodCredit` factor = `min(1, daysInPeriod/30)`, applied when a run is created
   for a short period and recorded in the manifest). This is an engine change with tests, not a UI
   change.
5. **The EPF September split.** The engine resolves rule-pack segments by effective date and
   allocates wages by day-level attendance (`resolveRulePackSegments`, `docs/ALGORITHMS.md` §2).
   A 20 Aug-19 Sep run contains the 17 Sep ceiling change, so the *computation* segments correctly.
   But the **ECR is filed per wage month** (August 1-31, September 1-30): one 20-20 run spans two
   ECRs, and each employee's contributions belong partly to each. Because PF is capped, rounded and
   ceiling-tested, a pro-rata split of the period total is **not** equal to the sum of two
   correctly computed month parts. The correct approach is to compute each calendar-month
   intersection with its own prorated salary and its own caps, and to aggregate per wage month -
   a real engine/export change (a "statutory wage month allocation"). Until it exists, an ECR
   built from a straddling run is wrong and must be refused.
6. **PT, ESI and LWF are monthly or half-yearly charges.** A 20-20 period that spans two months
   would charge one month's PT for two months' coverage (under-collection) unless the engine
   applies the charge per calendar month touched. ESI's contribution is monthly; LWF's deduction
   months (June/December) could be missed or double-charged depending on how the period is
   classified. Each of these needs an explicit per-month loop before the feature is trustworthy.
7. **Loans.** The assembler matches instalments by `to_char(due_date,'YYYY-MM') =
   to_char(periodStart,'YYYY-MM')`. For a period starting 20 Dec, an instalment due 5 Jan is paid in
   the NEXT run (20 Jan-19 Feb) - late, not double. A boundary shift, but a real one.
8. **Labels and FY.** The payslip label is `MONTHS[month-1] year` from `payroll_periods`
   (`payslip.service.ts`), and the TDS financial year is `financialYearOf(periodStart)`
   (`exports.service.ts`). A 20 Mar-19 Apr period is labelled March and lands in the old FY for the
   whole run. Add a `label` column and decide the FY boundary explicitly (the payment date is the
   defensible one for TDS).
9. **One-time entries** are matched by exact period start/end (`assembler.ts`), so changing a
   period's boundaries orphans entries already created for the old ones.
10. **Attendance.** The run requires the sheet to cover every service day (`attendanceMatches`,
    `period.ts`); a 20-20 period needs two calendar months of attendance. The importer is per day,
    so it works, but the operator must upload both months and the coverage report should say so.
11. **The UI.** The period selector is `YYYY-MM` (`PeriodContext.tsx`, `TopBar.tsx`); it must
    select a period row (id + label), not a month.

**Recommendation:** confirm the owner means A (payment period) or B (attendance cutoff) first. If B,
do B - it is a fraction of the work. If A, do the period-key migration, the short-period proration,
and the label/FY fixes in phase 1, keep the statutory exports **refused for straddling periods**
with a clear message, and treat the per-wage-month allocation as phase 2 with the SME.

### (d) The audited override - what to record and how to surface it

**Record (all in one transaction with the audit row):**

- **who**: the authenticated `user_id` (never an email typed into a form), and the tenant;
- **what**: the employee, the period/run, the exact missing requirements with each document's id and
  status at that moment (a JSON snapshot - a later change to the checklist must not rewrite what was
  missing then), and the checklist version;
- **when**: the database timestamp, plus the API's `request_id` so it ties to logs;
- **why**: a free-text reason with a minimum length, not a dropdown of euphemisms;
- **how long**: `expires_at` (one payroll period) and a revocation path;
- **the decision**: `ALLOW_PAYROLL`, and the run it was consumed by;
- **the acknowledgement**: the payroll approver's explicit acknowledgement at approval time
  (reusing `acknowledgedWarnings`), so a second person has seen it.

**Surface:**

- the run summary and the run page: a red banner with the count, each override's actor, reason and
  missing documents;
- the pre-flight: the override as a WARNING with an id, never as a resolved finding;
- the documents page: two columns, `Document status` and `Processing`, never one combined badge;
- the audit trail: `onboarding.override.granted` / `.revoked` / `.consumed`, searchable by employee
  (the audit search already indexes entity/entity id/actor/action/date);
- the payslip: nothing. It is an internal control, not an employee-facing fact (unless the owner
  wants a footer note - then it says "processed under an administrative exception", not "verified").

**Why this is defensible to an auditor:** the override cannot be edited or deleted (append-only,
hash-chained audit), it names a person, a reason, and the exact state that was bypassed, and the
frozen run manifest carries the override id. An auditor can answer "who let this payroll run without
documents, what was missing, when, and why" from the database alone.

### (e) Digital signature

**What makes a signature legally meaningful (verified, §9):**

- **IT Act 2000 s.2(1)(p)** defines "digital signature" as authentication by an electronic method
  under **s.3** - asymmetric crypto plus a hash function, with a key pair unique to the subscriber.
- **s.2(1)(ta)** defines "electronic signature" as authentication by an electronic technique in the
  **Second Schedule**, and includes a digital signature.
- **s.3A** allows an electronic signature that is (a) reliable and (b) specified in the Second
  Schedule. Reliability (s.3A(2)): the signature creation data is linked to the signatory and no
  one else; it was under the signatory's control at signing; a later alteration of the signature or
  of the information is detectable.
- **s.5** gives an electronic signature the same legal effect as a signature where a law requires
  one, if affixed in the manner prescribed by the Central Government.
- **s.10A** means an electronic contract is not unenforceable merely because it was formed
  electronically - the ordinary Contract Act requirements still apply.
- The Second Schedule currently lists e-authentication techniques based on Aadhaar e-KYC and other
  e-KYC services (eSign is delivered through Application Service Providers under the Controller of
  Certifying Authorities' framework).

**Therefore:** an image of a signature, a typed name or a checkbox is **not** a digital signature
and normally not an electronic signature under the IT Act. It can still be evidence of assent, and
the contract can still be enforceable under s.10A.

**What we can honestly implement without a licensed eSign provider:**

1. A generated offer letter PDF with a SHA-256 recorded in the DB.
2. An **acceptance record** (`letter_acceptances`): the employee's session identity, a typed full
   name, an explicit "I accept" action, the document hash, the timestamp and the request id. The
   UI and the PDF footer call it **"Electronic acceptance - not a digital signature"**.
3. Optionally a **platform seal**: an Ed25519/RSA key held in Secrets Manager signs the document
   hash server-side. It proves the file was not altered after sealing and that the platform issued
   it - it is not the employee's signature and must be labelled "platform seal". It is not a
   s.3 digital signature attributable to the employee, because the key is not the employee's.
4. The **`EsignProvider` seam**, identical in shape to the verification seam:
   `providerId`, `supports`, `sign(request): Promise<EsignOutcome>` with
   `NOT_SIGNED | PENDING | SIGNED(providerId, signatureRef, signedAt) | FAILED`. The default
   `NoopEsign` returns `NOT_SIGNED` and the DB refuses `SIGNED` without a provider id. A licensed
   eSign ASP plugs in here later, with Aadhaar eKYC and a real signature over the document hash.

**Labelling:** every surface (letter page, PDF footer, audit action) says `ACKNOWLEDGED` vs
`ESIGNED`, never "signed" for the former. The audit action for acceptance is
`letter.accepted` - not `letter.signed`.

**Honest limitation:** without a provider, we can prove *who accepted, when, and that the document
has not changed since*. We cannot prove *who they are* beyond their session, and we cannot produce a
signature the IT Act recognises as such.

---

## 6. Migration plan (summary)

| # | File | Type | Contains | Contract later |
|---|---|---|---|---|
| 0054 | `0054_tenant_branding.sql` | EXPAND | `tenant_branding` (+ RLS) | none |
| 0055 | `0055_document_vault.sql` | EXPAND | `document_requirements`, `employee_documents`, `employee_document_events` (+ RLS, FKs, indexes) | none |
| 0056 | `0056_document_verification_evidence.sql` | EXPAND | `document_verification_evidence`; the status CHECKs that require a provider for `VERIFIED` | none |
| 0057 | `0057_onboarding_override.sql` | EXPAND | `onboarding_overrides`, `onboarding_completions` (+ RLS, append-only triggers) | none |
| 0058 | `0058_offer_letters.sql` | EXPAND | `letter_templates`, `employee_letters`, `letter_acceptances`, `esign_events` | none |
| 0059 | `0059_payroll_cycle_expand.sql` | EXPAND | `payroll_cycles`; `payroll_periods.period_key/label/cycle_id`; backfill; `UNIQUE (tenant_id, period_key)` | yes |
| 0060 | `0060_payroll_cycle_contract.sql` | CONTRACT | drop `payroll_periods (tenant_id, year, month)` unique; `year/month` become a label | - |

After each: update `db/scripts/verify-rls.mjs` (the expected table count, currently 64), run
`npm run db:verify`, and add the new tables to the two-tenant proof. The migrations are not applied
while another agent lane is mid-flight (`docs/CONTINUATION.md`).

---

## 7. Build order and dependencies

**Phase A - foundations (independent, can run in parallel):**

1. **A1. The self principal** (§2.1): `SelfPrincipalGuard`, `actorKind/selfEmployeeId`,
   `withSelf`, the employee-A-vs-employee-B test, and the route-table test. *Everything self-service
   depends on this.*
2. **A2. Branding** (F6): the table, the API, the shell, the logo field in the payslip model.
   *The offer letter and the payslip depend on it.*
3. **A3. Attendance Excel hardening** (F4): the attendance-only endpoint, the upsert, the template,
   the coverage report. *Independent of everything else.*

**Phase B - the vault:**

4. **B1. Document vault** (F1): storage prefix + IAM, the tables, the self upload/download, the
   checklist, the admin view. *Depends on A1 (self) and A2 is not needed.*
5. **B2. Verification seam** (F2): the interface, the noop, the DB locks, the badge. *Depends on B1.*

**Phase C - the workflow:**

6. **C1. The documents gate and the override** (F7): the readiness service, the pre-flight finding,
   the run gate, the override table and surfaces. *Depends on B1 and B2 (the status vocabulary).*
7. **C2. Payroll assignment completion** (F3 part 1): `onboarding_completions` and the admin action.
   *Depends on C1.*
8. **C3. Offer letter + acceptance + eSign seam** (F3 part 2). *Depends on A2 (logo), existing
   salary versions; the eSign seam is independent of the verification provider.*

**Phase D - the heavy one:**

9. **D1. Variable periods, phase 1** (F5): the period-key expand, short-period proration, the label
   and FY fixes, the loan month fix, the UI period picker, the statutory refusal. *Depends on the
   contract migration 0060 before a non-calendar tenant is enabled.*
10. **D2. Per-wage-month statutory allocation** (F5 phase 2): the engine and export work, with the
    SME. *Depends on D1 and on `docs/ALGORITHMS.md` sign-off.*

**Why this order:** the principal is the security foundation (a document feature built on a
forgettable check is a data breach waiting for its first controller); the vault is the data model
every other feature reads; the verification seam must exist before any override, because the
override's whole honesty depends on the status vocabulary it bypasses; the variable period touches
every period-based query and should not be in flight while the documents and letters are being
built.

---

## 8. COULD NOT VERIFY

Every item below is a legal or regulatory question I could not settle from a primary source in this
session. The design does not rely on any of them being true; where it does rely on something, that
thing is in §9.

1. **Whether UIDAI's Aadhaar Data Vault (ADV) and HSM circulars apply to an employer** that collects
   its employees' Aadhaar for internal HR records without sending it to UIDAI for authentication.
   The 2025 circular speaks of "requesting entities"; a secondary source (a Khaitan & Co note)
   reads it as **not** applying to such employers. I did not read a UIDAI document that says so in
   terms. Treat it as unresolved; the conservative design (minimize, encrypt, restrict) is compliant
   either way.
2. **The contents and applicability of the Aadhaar (Data Security) Regulations, 2016.** Not read.
3. **Whether storing a full Aadhaar number for non-authentication purposes needs UIDAI's specific
   permission** (the 2021 Regulations' paragraph (o) says so for requesting entities). The
   applicability to an employer is the same open question as (1).
4. **eSign/ASP licensing details** - which providers are licensed today, what the CCA's eSign
   framework requires of an ASP, and what a Sub-ASP may do. The IT Act's electronic-signature
   scheme is verified (§9); the eSign ecosystem is not. This is the owner's research if a real
   signature is wanted.
5. **Whether a typed-name acceptance is legally sufficient for an offer letter** as a matter of
   Indian contract law. Sections 5 and 10A of the IT Act are verified; no case law on employment
   offer acceptance was read. This is a question for counsel, not for the code.
6. **Statutory retention periods for employee documents** (marksheets, identity copies,
   qualification proofs). DPDP s.8(7) and Rule 8 are verified; the labour/tax record-keeping periods
   are not. The design therefore makes retention a tenant policy with a conservative default, not a
   number invented here.
7. **Whether professional tax, ESI and LWF must be remitted twice when one pay period straddles two
   calendar months.** State- and portal-specific; no source read. The design refuses the statutory
   export rather than guess.
8. **EPFO's treatment of a non-calendar wage month** for the ECR (whether any split is allowed).
   No EPFO source read. The September 2026 split rule itself is documented in
   `docs/ALGORITHMS.md` from EPFO FAQ Q7-Q9.
9. **The Aadhaar Verhoeff checksum.** It is commonly cited as Aadhaar's check digit, but it is a
   format check regardless - it is never verification and the design does not depend on it.
10. **PAN verification channels** (the income-tax e-KYC / Protean services) and their licensing -
    not researched; the owner will research providers.
11. **Whether the "8-year books-and-records floor"** cited by the existing privacy module maps to a
    specific provision I verified. The module's own answer cites it; I did not re-verify it here.
12. **The exact scope of the DPDP Act's commencement**: I verified 13 May 2027 for the substantive
    sections from G.S.R. 843(E) and `Rule 1` as reported; some commentators count 14 May 2027. Plan
    to the earlier date.

---

## 9. Sources (verified in this session)

- Aadhaar Act 2016 s.29 (India Code): https://www.indiacode.nic.in/show-data?actid=AC_CEN_37_85_00001_201618_1517807328460&orderno=32&sectionId=3607&sectionno=29
- Aadhaar Act 2016, as amended to 1 July 2026 (India Code PDF): https://indiacode.gov.in/server/api/core/bitstreams/afb4d7e0-3925-4b37-b1d0-e1398b13e939/content
- Puttaswamy v. Union of India (2018), Supreme Court of India, WP(C) 494/2012: https://api.sci.gov.in/supremecourt/2012/35071/35071_2012_Judgement_26-Sep-2018.pdf (Section 57 held unconstitutional in part; s.139AA linking upheld)
- UIDAI Circular No. 14 of 2025 (ADV/HSM): https://uidai.gov.in/images/Circular-No.14_of-2025.pdf
- UIDAI ADV/HSM FAQs (4 Nov 2025): https://uidai.gov.in/images/FAQs_Aadhaar_Data_Vault_03112025_v10.pdf
- Aadhaar (Authentication and Offline Verification) Regulations 2021: https://uidai.gov.in/images/The_Aadhaar_Authentication_and_Offline_Verifications_Regulations_2021-_Clean_copy-30122025.pdf
- DPDP Act 2023 (India Code PDF): https://www.indiacode.nic.in/indiacode/bitstream/123456789/22037/1/a2023-22.pdf
- DPDP Act 2023 s.7 (India Code): https://www.indiacode.nic.in/show-data?abv=CEN&actid=AC_CEN_45_0_00003_2023-22_1763464807080&orderno=7&orgactid=AC_CEN_45_0_00003_2023-22_1763464807080&sectionId=101273&sectionno=7&statehandle=123456789%2F1362
- DPDP Act 2023 s.8 (India Code): https://indiacode.nic.in/show-data?abv=CEN&actid=AC_CEN_45_0_00003_2023-22_1763464807080&orderno=8&orgactid=AC_CEN_45_0_00003_2023-22_1763464807080&sectionId=101274&sectionno=8&statehandle=123456789%2F1362
- DPDP Rules 2025 (G.S.R. 846(E)): https://meity.gov.in/static/uploads/2025/11/53450e6e5dc0bfa85ebd78686cadad39.pdf ; commencement notification G.S.R. 843(E): https://meity.gov.in/static/uploads/2025/11/c56ceae6c383460ca69577428d36828b.pdf
- IT Act 2000 (India Code consolidated): https://indiacode.nic.in/bitstream/123456789/13116/1/it_act_2000_updated.pdf
  - s.2(1)(p)/(ta), s.3, s.3A, s.5, s.10A read from the consolidated text.

Repo sources (read, not cited as law): `docs/FEATURE-MATRIX.md`, `docs/CONTINUATION.md`,
`docs/ALGORITHMS.md`, `docs/architecture/API-CONTRACT.md`, `db/migrations/0001-0053`,
`apps/api/src/tenancy/*`, `apps/api/src/session/*`, `apps/api/src/payroll/payroll.service.ts`,
`apps/worker/src/main.ts`, `packages/payroll-engine/src/period.ts`,
`packages/payroll-runner/src/assembler.ts`, `packages/payslip/*`, `packages/importers/*`,
`apps/api/src/importers/importers.service.ts`, `apps/api/src/attendance/attendance.service.ts`,
`apps/api/src/release/*`, `apps/api/src/admin/*`, `apps/api/src/privacy/*`, `db/scripts/verify-rls.mjs`,
`infra/terraform/s3.tf`, `infra/terraform/iam.tf`.
