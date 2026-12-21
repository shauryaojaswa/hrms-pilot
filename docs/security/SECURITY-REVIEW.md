# Security review — 18 December 2026

**Scope:** the master brief's Phase 5 item 7 — *"Perform security review and
remediation, including tenant isolation, auth/session, IDOR, file imports,
injection, rate limiting, secrets, dependency/container scanning, and
sensitive-data exposure."*

**Rule for this document:** every line is either a **finding with a fix** or a
**control with the evidence that proves it**. Nothing is asserted because it
sounds right. Where a control has not been proved, it says so.

**Status:** the engineering half is done. The half that needs the deployed
environment (scanning the running stack, the WAF's own configuration, a
penetration test) is blocked on AWS credentials and is listed as open.

---

## Findings this cycle (both fixed)

### F-1 · CSV formula injection through the employee name — **FIXED**

**Severity:** medium-high · **Class:** CWE-1236

An employee's name is free text. The statutory files (ECR, ESI, PT, LWF) are
CSVs, and a payroll manager opens those files in Excel before uploading them.
A cell whose first character is `=`, `+`, `-` or `@` is a **formula** in Excel,
LibreOffice and Google Sheets — so a name like
`=HYPERLINK("http://evil.example","click me")` became a live link on the
payroll manager's machine the moment they opened the file.

The CSV writer quoted correctly for RFC 4180 (commas, quotes, newlines) but
did nothing about formulas, and `fullName` goes into the ECR, ESI, PT and LWF
exports.

**The fix is at the boundary, not at the export.** The rule is enforced where the
value is *written* — the employee API, the reference data (locations,
departments, designations, shifts), the leave types, and the bulk importer
(which writes employees itself and so needed the rule of its own). That gives
two properties:

- no export, in any format, can carry a formula — not the statutory files, not
  the employee register, not the bank file;
- **no legitimate name is silently mangled** on its way to a statutory portal.
  Prefixing the cell with `'` in the export would have been the usual advice,
  but it would put `'=HYPERLINK(...)` into a filing the EPFO portal reads.
  Refusing the value on the way in is the only fix that serves both.

A name that legitimately begins with one of those characters is **refused with
an explanation**, not rewritten. In an Indian payroll, no person's name begins
with `=`, `+`, `@` or `-`.

*Evidence:* `apps/api/src/common/spreadsheet.ts`, applied in
`employees.service.ts`, `reference.service.ts`, `leave.service.ts` and
`importers.service.ts`; proven by
`apps/api/test/spreadsheet-safety.integration.test.ts` (6 tests), including
that the importer reports a **row** error for one bad row and still imports the
good ones.

### F-2 · A person's email and phone copied into the append-only audit log — **FIXED**

**Severity:** medium · **Class:** DPDP data minimisation, CWE-532

The tenant-administration module recorded `before` and `after` as the **whole
row** of the `users` table. That row carries `email` and `phone`. The audit log
is append-only and readable by anyone with the broad `payroll.view` role, so
those copies are permanent and cannot be withdrawn when the person leaves or
asks for erasure — which is exactly what the master brief asks for
(*"avoid sensitive raw values in audit before/after payloads"*).

**Fixed:** the audit payload now records the **access facts** — status, roles,
employee binding, entity binding — which is what an auditor is asking about.
The person's identity is already in the row's `entityId`.

*Evidence:* `apps/api/src/admin/admin.service.ts` (`accessSnapshot`).

---

## Controls, and the evidence for each

| Area | Control | Evidence |
|---|---|---|
| **Tenant isolation** | every tenant table has `ENABLE` + `FORCE ROW LEVEL SECURITY`, the policy `app_current_tenant()`, and an index leading with `tenant_id`; composite tenant-safe FKs | `node db/scripts/verify-rls.mjs` — **120 checks, 0 failures** over **63 tenant tables + 2 identity tables**; the suite asserts a second tenant cannot read or write the first's rows, and that the app role sees nothing without a context |
| **Auth** | Cognito OIDC + PKCE S256; the browser holds **no token** — the session lives in an `HttpOnly`, `Secure`, `SameSite` cookie | ADR-014; the session id **is** the credential and the database enforces who may read the row |
| **Session** | sessions live in Postgres, not process memory (an in-process map signed users out at random behind more than one API task); deactivating a user **revokes** their sessions | `apps/api/src/session/session.store.ts`; the tenant-administration test proves a deactivated user's session no longer resolves |
| **Scope / IDOR** | the scope is in the **SQL**: a user may be bound to one employee or to one legal entity, and the binding comes from the `memberships` row | `apps/api/test/access-scope.integration.test.ts`, `self-service.integration.test.ts`, `manager-scope.integration.test.ts`, `tenant-admin.integration.test.ts` — a user without the right scope gets 403, including by guessing an id |
| **Injection** | every **value** is a bound parameter. The only interpolations are **column names**, and every one of them comes from a fixed whitelist in the code, never from a request | grep across `apps/api/src`: the `UPDATE employees SET ...` builder takes literal column names; the onboarding template's registration type maps through a fixed `colMap` and an unknown type is refused |
| **File imports** | the CSV body is capped (20 MB for the raw text, 2 MB for JSON); an amount is read as an exact integer paise string and an unreadable one is **refused**; a bad row is a **row error**, and the good rows still land | `apps/api/src/importers/importers.service.ts`; F-1 above |
| **Rate limits** | per route class, keyed by the **verified** identity (tenant + user); the sign-in paths by the **client's** IP (one trusted proxy hop, because the API is only reachable through the ALB), before the body is parsed; deny by default; a limiter that cannot reach its store **refuses** the request rather than letting it through unlimited; the readiness probe is never rate limited; a test proves that one client's flood does not throttle another client | ADR-016; `apps/api/test/rate-limit.integration.test.ts` |`apps/api/test/rate-limit.integration.test.ts` (10 tests) |
| **Idempotency** | every retryable mutation takes an `Idempotency-Key`; the same key with the same body replays the original response; the same key with a different body is a 409; a claim left by a crashed process is taken over after two minutes | ADR-016; `apps/api/test/idempotency.integration.test.ts`, `idempotency-stale.integration.test.ts` |
| **Secrets** | no secret in the source (grep for key-shaped literals: none); the identifier-encryption key comes from the environment and the API **refuses to start** without it in production; Terraform generates the secrets | `apps/api/src/config.ts`; `infra/terraform/secrets.tf` |
| **Sensitive data at rest** | the PAN, UAN, Aadhaar reference and ESI IP number are **encrypted** (AES-256-GCM, versioned authenticated envelope); bank account numbers are **masked** in every response, in the export and in the audit log | `apps/api/src/common/crypto.ts`; `apps/api/test/encryption.integration.test.ts` |
| **Payslip PDF in the employee's hands** | the PDF an employee downloads is **password-protected** (PDF standard security handler, revision 4, AES-128): the gross pay, the deductions, the name and the account number are not readable in the file, and the document does not open without the password. The password is **derived per employee** from the application key with a separate HMAC label, so it is never stored, never in plaintext and never next to the document; it is recovered by deriving it again and it is shown to the employee in the self-service portal, in a `no-store` response. The password is never in the PDF, never in a URL, never in a header, never in a log line and never in an error message. The file is proved openable with the password before it is served | `packages/payslip/src/security.ts`; `apps/api/src/payslips/payslip-password.ts`; `apps/api/test/payslip-pdf.integration.test.ts` |
| **Credentials in CI** | the image-push role and the infrastructure-apply role are **separate**; the apply role is scoped to a GitHub **environment** with a required reviewer; there are no long-lived AWS keys in CI | `infra/terraform/oidc.tf`; `.github/workflows/deploy-infra.yml` |
| **Production hardening** | dev headers are rejected in production; the cookie domain, the Cognito configuration and the encryption key are all required, and the process **will not start** without them | `apps/api/src/config.ts`; `apps/api/test/unit/config.test.ts` |

---

## Open (blocked on the environment, not on us)

| # | Item | Blocked on |
|---|---|---|
| O-1 | Dependency scanning (`npm audit`, and a container scan of the three images) in CI | the scanning tool needs to run in the pipeline — the **job** can be written now, the **result** needs the network and the registry |
| O-2 | A scan of the deployed environment: the WAF's rules, the ALB's access logs, the security groups, the bucket policies | AWS credentials and a deployment |
| O-3 | An external penetration test | budget and a window |
| O-4 | The DP Act 2023 compliance review (this document is engineering evidence, not legal advice) | a lawyer |

---

## One finding that was about reliability ? and is now closed

**N-1 ? One tenant's flood slowed another tenant ? FIXED.**

**What the drill measured first:** the noisy-neighbour drill showed the quiet
tenant's read p95 at **4,406 ms** while another tenant saturated the API with
previews (the noisy tenant's own p95 1,952 ms). No timeouts, no errors ? the
service degraded rather than failed ? but a tenant could make another tenant's
payroll slow, which is exactly the shape the brief asks to be tested.

**The cause was not a quota.** A preview of a hundred employees is about a
second and a half of straight-line CPU, and on a single-threaded server that is
a second and a half in which **nobody else is served**. The rate limiter was
already in place; the problem was upstream of it, in the event loop.

**The fix:** `computePayrollRunAsync` ? the same arithmetic, with the loop
handed back between employees. The proof that the arithmetic did not change is
`packages/payroll-engine/test/yielding-run.test.ts`: the same results, the
same totals, the same warnings and blockers, and the same **run hash** for 1,
23 and 100 employees and for every yield interval. Determinism is the engine's
non-negotiable, and yielding does not touch it.

**After the fix, the same drill:** the quiet tenant's read p95 fell from
**4,406 ms to 1,209 ms** - under the 2,000 ms target - with **zero timeouts**,
and the noisy tenant served **7,337** previews (`noisy-neighbour.json`, 18 Dec
2026; an earlier revision of this paragraph printed 1,105 ms and 19,002
requests, which the artifact does not reproduce). One tenant's flood no longer
slows another tenant's reads by a factor of four.

### What this still does not solve, honestly

| # | Item | Why it is not done |
|---|---|---|
| N-2 | A **per-tenant** admission budget at the API. The limiter is per *identity*, so a tenant with a thousand employees has a thousand budgets | needs a shared per-tenant counter and a queue for the excess. The trigger is a measured regression of the noisy-neighbour drill, not a guess |
| N-3 | The **worker** is fair between tenants; the **API** is not | the API's fairness is a request-admission problem, not a scheduling one |
