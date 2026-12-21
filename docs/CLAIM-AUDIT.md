# Claim audit of the eight hrms documents

**Audited:** 21 Dec 2026, repository `hrms` at HEAD `78e9052`.
**Scope:** `docs/CONTINUATION.md`, `FEATURE-MATRIX.md`, `RUNBOOKS.md`, `RPO-RTO.md`,
`SUPPORT-OWNERSHIP.md`, `ALGORITHMS.md`, `OSS-TESTING-TOOLCHAIN.md`, `OSS-CAPABILITY-RESEARCH.md`.
**Method:** every claim below was checked against the code, the git history, the
`tests/load/artifacts/*.json` written by the documented commands, or by running the documented
command locally (read-only). No AWS access, no network, no docker build, no E2E suite and no restore
drill were run. The local Postgres 17 was used read-only (`db/verify` runs inside a transaction it
rolls back).
**Commands actually run:** `npx vitest run`, `npm run test:property:fastcheck`, `npm run typecheck`,
`npm run db:verify`, `npm run db:lint`, `npm run lint:tenancy`, `npm run lint:secrets`,
`node db/scripts/migrate.mjs --status`, plus `git log`/`git cat-file` and direct JSON/SQL reads.

**The repository moved during the audit.** It started at `0d23c71`, reached `97e9ef7` and then
`78e9052`, and while the audit ran an uncommitted release-channel change appeared together with
`db/migrations/0053_release_s3_channel.sql` (created and applied at 11:13-11:14 local). Line
numbers in the docs are quoted as read at `78e9052`; counts are stated with the moment they were
taken.

---

## Summary

| Class | Count |
|---|---|
| REPRODUCIBLE | 24 (section 1) |
| CONTRADICTED | 13 (section 2) |
| STALE | 16 (section 3) |
| UNREPRODUCIBLE | 4 (section 4) |
| UNVERIFIABLE | 18 (section 7) |
| Statutory claims | 9 areas, separately classified (section 5) |

The short version:

- The biggest true numbers are fine: **123 RLS checks / 0 failures over 64 tenant tables**,
  **68 public tables**, **48 property tests over 5 files** and the **232-finding squawk baseline with
  0 NEW** all reproduce exactly.
- The test count of **3,355 / 57 files** (FEATURE-MATRIX) is false; the measured number is
  **659 tests across 79 files**.
- Every migration count in every document is wrong today (**44, 45, 48, 20 applied**); there are
  **50 migration files**, and 50 have been applied locally.
- The pilot timings, the noisy-neighbour preview count and the growth projection in the docs do not
  match the JSON artifacts the documented commands write.
- The one "SLOs closed" row is contradicted by the repository's own artifacts and by another row of
  the same document.
- The OSS capability research's "verifiably absent" list is now false for PDF, `.xlsx`, the ESI
  spreadsheet, IFSC validation and Nodemailer.
- The statutory documentation claims every number was verified against primary sources, but no
  primary source is in the repository, and the research file it cites does not exist.

---

## 1. Reproducible claims (checked and reproduced)

| # | Claim | Where | How reproduced |
|---|---|---|---|
| 1 | 123 checks, 0 failures, 64 tenant tables | CONTINUATION 127 | `npm run db:verify`; the verifier prints "found 64 tenant-scoped tables (expected 64)" and ends "123 checks, 0 failure(s)" |
| 2 | 68 tables | FEATURE-MATRIX 81 | SQL: 68 base tables in `public` |
| 3 | 48 property tests / 5 files | CONTINUATION 128 | `npm run test:property:fastcheck`: 5 files, 48 tests passed |
| 4 | 27,100 generated cases | CONTINUATION 128 | Arithmetic on the source: 38 `numRuns` declarations across the four main suites at 500 each = 23,400; `shrinking.test.ts` runs 200 + 500 + 3,000 = 3,700; total 27,100 exactly |
| 5 | Typecheck clean | CONTINUATION 126 | `npm run typecheck` (`tsc -b`) produced no output |
| 6 | 232 known findings, 0 NEW | CONTINUATION 129 | `npm run db:lint`: 232 findings, baseline 232, NEW 0 |
| 7 | Semgrep 0 ERROR, 1 documented warning | CONTINUATION 130 | `npm run lint:tenancy`: 0 ERROR, 1 WARNING (`apps/api/src/ratelimit/rate-limit.service.ts:119`) |
| 8 | No new secrets | CONTINUATION 131 | `npm run lint:secrets`: baseline 2, history findings 0, staged 0 |
| 9 | 9 hot-path query plans hold | FEATURE-MATRIX 145, CONTINUATION 139 | `tests/load/artifacts/query-plans.json`: 9 results, all `ok: true` |
| 10 | No ADR-017 trigger crossed | FEATURE-MATRIX 146, CONTINUATION 140 | `growth-projection.json`: `crossed: []` |
| 11 | A killed worker finishes the month once | FEATURE-MATRIX 98, CONTINUATION 570 | `worker-drill.json`: all four checks true, 60 statements for 60 employees |
| 12 | A restart during a run duplicates nothing | SUPPORT-OWNERSHIP 42, RPO-RTO 88-89 | `deploy-during-payroll.json`: all checks true, 40 statements / 40 employees |
| 13 | A duplicate device push creates one punch | RPO-RTO 90 | `duplicate-device-push.json`: `punchesInDb: 1`, checks true |
| 14 | A stalled database fails cleanly and recovers | RPO-RTO 91 | `db-timeout.json`: `noRequestHung`, `allFailedCleanly`, `recoveredAfterStall` all true |
| 15 | Three tenants queued together take turns | FEATURE-MATRIX 98 | `worker-fairness.json`: `theTenantsInterleaved: true` |
| 16 | Reconciliation rehearsal finds exactly the introduced difference | FEATURE-MATRIX 95 | `reconciliation-rehearsal.json`: 1 difference, `unexplained: 0`, all checks true |
| 17 | Read load: 28,769 requests, 143.8 rps, p50 768 ms, p95 1,571 ms, p99 2,089 ms | CONTINUATION 354-355 | `read-300-pool50-20261218-061652.json` reproduces every figure exactly (the newer run, 11:35, is worse: p95 2,013 ms) |
| 18 | Exports bounded at 2,000 employees, refused with 413 | FEATURE-MATRIX 85, SUPPORT-OWNERSHIP 34 | `config.ts` default `maxExportEmployees` 2000; `export-bounded.integration.test.ts:154` asserts 413 and `:179` asserts the limit |
| 19 | Preview bounded to 100 named employees | FEATURE-MATRIX 29 | `payroll.service.ts:1316-1324` |
| 20 | Payslip PDF is a real, byte-identical renderer | FEATURE-MATRIX 41 | `packages/payslip/src/pdf.ts` (`renderPayslipPdf`, pdfkit ^0.21.0), `payslip-pdf.test.ts`, `payslips.controller.ts:89` |
| 21 | Real `.xlsx` import and ESI workbook export | FEATURE-MATRIX 44, 54 | `packages/importers/src/xlsx.ts` (read-excel-file ^9.3.30), `export-builders.ts:232-266` (write-excel-file), `GET /v1/exports/esi.xlsx` |
| 22 | IFSC validated against a bundled directory | FEATURE-MATRIX 42 | `apps/api/src/common/data/IFSC.json` (1,089,201 bytes) and `apps/api/src/common/ifsc.ts` |
| 23 | Session cookie `hrms_session`, HttpOnly/SameSite=Lax/Secure-on-HTTPS, 8 h | RUNBOOKS 137-147 | `session.service.ts:5,121-129`; the 28800 s max-age is quoted in CONTINUATION 622 |
| 24 | Idempotency claim taken over after two minutes; 90-day device payload retention | FEATURE-MATRIX 76, 56 | `idempotency.service.ts:18-22`; `0034_device_ingestion.sql:10,15` |

Also reproduced in passing: `ap-south-1` (`variables.tf`), `rds_multi_az = false`,
`db_backup_retention_days = 1` and `log_retention_days = 14` (`envs/prod.tfvars`), the four ECS
services (api, worker, web, pgbouncer), the documents S3 bucket with `payslips/*` in the IAM
policy, the seven CloudWatch metric alarms, the rule-pack routes `GET /`, `POST /` and
`POST requests/:id/approve`, and the CI workflow's jobs (`ci.yml`).

---

## 2. CONTRADICTED claims

| # | Claim | Where | What was checked -> what was found |
|---|---|---|---|
| 1 | "3,355 passed, 57 files" | FEATURE-MATRIX 134 | `npx vitest run` -> **79 files, 659 tests**. CONTINUATION 142-145 already withdraws this exact figure, but FEATURE-MATRIX still prints it. |
| 2 | "100 checks, 0 failures" | FEATURE-MATRIX 67 | `npm run db:verify` -> **123 checks, 0 failures** (the same file says 121 at 83 and 138). |
| 3 | Pilot timings: import 8.8 s, bank 3.4 s, enqueued 64 ms, computed 6.3 s, approval 109 ms, lock 97 ms, bank file 379 ms, total 19.2 s | CONTINUATION 97-104 | `tests/load/artifacts/pilot-run.json` (written by the documented `pilot-run.mjs`, 18 Dec): import **12,218 ms**, bank **6,393 ms**, enqueued **124 ms**, computed **6,228 ms**, approval **136 ms**, lock **54 ms**, bank file **361 ms**, total **25,514 ms**. |
| 4 | "the run takes 5.2 s and the whole cycle 19.4 s" | FEATURE-MATRIX 93 | Same artifact: run computed **6,228 ms**, whole cycle **25,514 ms**. |
| 5 | "the noisy tenant served 19,002 previews" | CONTINUATION 322 | `noisy-neighbour.json`: noisy **7,337 served** (quiet p95 1,209 ms). |
| 6 | "the largest table reaches 7.2M rows against a 20M trigger" | FEATURE-MATRIX 87 (also `docs/performance/DRILLS.md:42`) | `growth-projection.json`: the largest projection is `attendance_days` at **2,160,000**; all four tables sum to 2,874,240; `crossed: []`. No 7.2M figure exists in the artifact. |
| 7 | "SLOs - **closed** - read p95 under 300 ms" | CONTINUATION 568 | Every 300-VU read artifact fails the 300 ms target: p95 **1,571 ms** (06:16), **2,013 ms** (11:35), **1,229 ms** (`read-fixed`), **3,816 ms** (`read-clean`). Only the 30-VU run passes (~196 ms). CONTINUATION 355-356 itself says the target is "still not met", and FEATURE-MATRIX 144 prints "target 300 ms". |
| 8 | "`POST /v1/rule-packs/:code/versions`" as the rollback path | RPO-RTO 51 | `apps/api/src/rule-packs/rule-packs.controller.ts`: only `GET /v1/rule-packs`, `POST /v1/rule-packs` and `POST /v1/rule-packs/requests/:id/approve` exist. The route in the RPO document does not exist. (RUNBOOKS 3.2 uses the correct command.) |
| 9 | The local restore drill: "117 checks ... 1,820 employees" versus "121 checks ... 2,885 employees" | CONTINUATION 204 versus FEATURE-MATRIX 83 and RPO-RTO 80 | Two documents describe the same drill with different check counts and different employee counts; both cannot be true. Today's verifier reports 123 checks, so both are also behind the code. |
| 10 | Deployed check result: "39/40" versus "39/39" versus "20 of 20" | CONTINUATION 136 and 745 ("39/40"), CONTINUATION 567 ("**39/39**"), FEATURE-MATRIX 81 ("**20 of 20**") | The tool has 35 literal `record()` calls plus loops, so different totals are possible across versions, but the documents present the same check with three different results. |
| 11 | "A PDF renderer anywhere in the product: absent ... treat the PDF as a gap" | OSS-CAPABILITY-RESEARCH 42 | `packages/payslip/src/pdf.ts` exists (committed), with a byte-identical test and a tenant-scoped API route. The report's claim is false at HEAD. |
| 12 | "Hand-rolled SMTP delivery (raw socket)" | OSS-CAPABILITY-RESEARCH 33 | `apps/api/src/release/release-channel.ts` now contains `SmtpDeliveryAdapter` built on Nodemailer (^10.6.8). |
| 13 | ".xlsx reading absent", "no real spreadsheet writer for the ESI file", "IFSC directory validation absent", "payslip is HTML/text/JSON" | OSS-CAPABILITY-RESEARCH 31, 43, 44, 45 | All four now exist: `packages/importers/src/xlsx.ts`, `buildEsiSpreadsheet` + `GET /v1/exports/esi.xlsx`, the bundled IFSC directory, and the PDF. |

---

## 3. STALE claims (were true at an earlier commit; the repo has moved)

| # | Claim | Where | What was checked -> what was found |
|---|---|---|---|
| 1 | "638 passing (78 files)" | CONTINUATION 125 | `npx vitest run` -> **79 files, 659 tests** (one commit later; the tree also gained uncommitted release tests). |
| 2 | "121 checks" | FEATURE-MATRIX 83, 138; RPO-RTO 76, 80; OSS-TESTING 376; CONTINUATION 53, 75, 138, 570 | `npm run db:verify` -> **123**. (The "64 tenant tables" part is correct.) |
| 3 | "45 SQL migrations" | OSS-TESTING 36, 255; CONTINUATION 697 | **50** `.sql` files on disk (49 at the start of the audit), 50 applied locally. |
| 4 | "across 48 migrations" | CONTINUATION 129 | **50**. (The 232 findings / 0 NEW part reproduces; note the lint tool prints "migrations linted 45", which is the number of files *with findings*, not the number of migrations.) |
| 5 | "44 migrations" | FEATURE-MATRIX 81; CONTINUATION 476 | **50** locally; the deployed count cannot be checked (see section 8). |
| 6 | "20 applied (0022 identity sessions)" | FEATURE-MATRIX 139 | `schema_migrations`: **50 applied**, latest `0053_release_s3_channel.sql`. |
| 7 | "20 routes build" | CONTINUATION 133; FEATURE-MATRIX 140 | `apps/web/src/app` has **38 `page.tsx` + 1 `route.ts`**; the 20-Dec `.next` manifest lists **41 routes** (including `/_not-found/page` and `/opengraph-image/route`). |
| 8 | "21 passed" browser journeys | FEATURE-MATRIX 143; CONTINUATION 798 ("the 21 browser journeys") | 19 spec files containing **26 `test(` blocks**. |
| 9 | "two full suites pass at the same time: 21/21 each" | CONTINUATION 135, 261 | The suite is now 26 journeys; the document itself admits it was not re-verified since the growth. |
| 10 | "63 `CREATE INDEX` not `CONCURRENTLY`" and "41 `CREATE POLICY`" | OSS-TESTING 256-257 | Grep today: **64** and **44**. (squawk reports 82 `require-concurrent-index-creation` findings - a per-finding count, a different basis.) |
| 11 | "`test:golden` points at a directory which does not exist on disk" | OSS-TESTING 115-117 | `packages/payroll-engine/test/golden` **exists** (README plus `__golden__/*.json`). |
| 12 | "Property invariants: hand-rolled `mulberry32`, 3 seeds x 100 cases" | OSS-TESTING 19 | `invariants.test.ts` uses **fast-check** (its own header says it "used to" use mulberry32); 5 property files, 48 tests. |
| 13 | "7,737 served previews", "1,105 ms" quiet p95 | RPO-RTO 92; SUPPORT-OWNERSHIP 30 | `noisy-neighbour.json`: **7,337** served, quiet p95 **1,209 ms**. |
| 14 | "The AWS drill ... not yet measured on AWS", "no daily snapshot" | RPO-RTO 39, 52-53 | CONTINUATION 570 reports the RDS drill **PASSED on AWS on 20 Dec 2026** (915 s). The deployed result itself cannot be checked here; the RPO document was simply not updated. |
| 15 | "Last commit: `fbda316`" | CONTINUATION 154 (FEATURE-MATRIX 3 also calls fbda316 its baseline) | HEAD is **`78e9052`**. |
| 16 | Research pinned to commit `0d2694d` and a "ground truth" table of the old tree | OSS-CAPABILITY-RESEARCH 4-6, 25-45 | `0d2694d` exists in history but the repo is many commits ahead; the "ground truth" rows (payslip HTML/text/JSON, raw-socket SMTP, no `.xlsx`) are no longer true (see also CONTRADICTED 11-13). |

---

## 4. UNREPRODUCIBLE claims (no command or artifact reproduces them)

| # | Claim | Where | What was checked -> what was found |
|---|---|---|---|
| 1 | "499 tests" | CONTINUATION 685 | No run produces 499. Today: 659 across 79 files. The other recorded counts are 3,113, 3,139, 3,355 and 638 - none is 499. |
| 2 | "A run that fails carries `status: FAILED` and a `failureReason`", with `jq '{id,status,failureReason,blockers,warnings}'` on `GET /v1/payroll/runs/:id` | RUNBOOKS 170, 176 | `payroll.service.ts:720+` (`getRun`) selects id, status, engine_version, snapshot_hash, created_by, created_at, employee counts, entity and two top-up columns - **no failure_reason, no blockers, no warnings**. `RunSummary` (L70-95) has blockers/warnings but no failureReason. Only the worker writes `payroll_runs.failure_reason` (`apps/worker/src/main.ts:307`). The documented command prints null. |
| 3 | `STATE-RULES-RESEARCH-2026-12-17.md` as the source of the PT research | ALGORITHMS 132-133 | The file does not exist anywhere in the repository (`docs/research` holds four different files). |
| 4 | `ARCHITECTURE.md` cited for invariants and tenancy | OSS-TESTING 50, 162 | `docs/architecture/ARCHITECTURE.md` does not exist. |

---

## 5. Statutory claims and their verification status

This is the priority class: a statutory number presented as verified when it is not.

**The overarching claim (ALGORITHMS 3-5): "Every number in the rule-packs was verified against
primary sources ... before being encoded."** Status: **UNVERIFIABLE as presented**. No primary
source is in the repository; `docs/compliance/SOURCES.md` is a list of URLs with an access date, and
the state-rules research file ALGORITHMS cites is missing (section 4, #3). The HIGH/MEDIUM
confidence labels are self-assigned and cannot be re-derived from the repo. Whether a given number
is right against the law is outside what this audit can check offline.

What the code does contain, per area:

| Area | What the doc claims | Code backing found | Status |
|---|---|---|---|
| Wage base, 50 % add-back (ALGORITHMS 13-57) | The Code wage definition, MoLE illustration 60,000 / 30,000 | `packages/payroll-engine/src/wages.ts`; golden test `engine.test.ts:142` "reproduces MoLE's Nov-2026 illustration" | Encoded and tested; law itself external |
| EPF / EPS / EDLI (ALGORITHMS 77-109) | Ceiling 25,000 from 17 Sep 2026, EPS max 2,083, EDLI max 125, admin min 500/75, September split month | `rules.ts:32-37` (admin), `rules.ts:61-79` (25,000 ceilings), `engine.test.ts:324` "September 2026 split month"; old pack effective to 2026-09-16 | Encoded and tested; law external |
| ESI (ALGORITHMS 113-125) | 0.75 / 3.25 %, limit 21,000 | ESI rule pack in `rules.ts`; the portal-vs-statute disagreement is itself an open SME item | Encoded; law external |
| Professional tax (ALGORITHMS 129-179) | "36 states/UTs: 20 levy, 2 do not collect, 14 never levied", 6 deliberately unencoded | `STATE_PT_PACKS`: **32 packs over 31 distinct state codes**; 5 states/UTs have no pack, consistent with the 6-unencoded list (the sixth is Tamil Nadu outside Greater Chennai); the source research file is missing | Partly reproducible; the 20/2/14 split and the "29 state vectors" (FEATURE-MATRIX 22) cannot be derived from the code |
| Labour welfare fund (ALGORITHMS 183-209) | 16 charging states, all 36 states/UTs resolve to a pack | `STATE_LWF_PACKS`: **39 packs over 36 distinct states** - the "all 36 resolve" part reproduces; the Kerala S&E fund is explicitly not modelled in the pack notes | Partly reproducible; the 16-state figure is external |
| TDS (ALGORITHMS 213-258) | Slabs, rebate, surcharge cap, standard deduction | `rules.ts` slab/surcharge packs (e.g. 20-24 L at 25 %, surcharge cap 25 % at 2 crore); `tds.ts` (annual projection is stated house policy) | Encoded; law external |
| Gratuity / bonus / overtime (ALGORITHMS 264-268) | Gratuity cap 20 lakh, bonus ceiling 7,000, OT 2x on 26/8 | `rules.ts:301-318` (gratuity, cap `2000000`), `rules.ts:323-339` (bonus, ceiling `7000`); OT divisors 26/8/2 in the payroll policy | Encoded |
| Maternity (ALGORITHMS 269) | 26 weeks, 3,500 medical bonus, crèche at 50+, marked HIGH | Only an attendance day status `MATERNITY` exists (`attendance.service.ts:8`); no statutory maternity computation, medical bonus or crèche rule was found in the engine | **Not backed by code** |
| Karnataka earned leave (ALGORITHMS 270) | 1 day per 20 days, carry-forward cap | Leave types/accrual are configurable in the API; no Karnataka-specific statutory pack was found | Not verified |

---

## 6. "DONE" rows not backed by code

Every DONE row in FEATURE-MATRIX was checked against a route, table, package or artifact. Most are
backed. The brief's example - "the payslip PDF is DONE but there is no renderer" - **does not hold
at HEAD**: `packages/payslip/src/pdf.ts` exists, is tested, and the row is now honest at
**PARTIAL** (the S3 artifact store and a real SMTP server are the remaining gaps; an uncommitted
`s3-document-store.ts` appeared during the audit, so that half is in flux). The rows with numbers
or claims that are not backed:

| Row | Where | Problem |
|---|---|---|
| Observability - "the CloudWatch dashboard and **eight** alarms exist" | FEATURE-MATRIX 82; SUPPORT-OWNERSHIP 76 | Terraform defines **7** `aws_cloudwatch_metric_alarm` resources plus 1 SNS topic. "Eight" counts the topic as an alarm. The no-subscriber part is real (`alarm_email = ""`). |
| Remote state / OIDC deploy - "101 resources ... **20 of 20** deployed checks pass ... 44 migrations on 68 tables" | FEATURE-MATRIX 81 | Cannot be checked without AWS; and 20/20 conflicts with CONTINUATION's 39/40 and 39/39 (section 2, #10). The Terraform today has 120 `resource` blocks, so 101 is at best a deploy-time count. |
| Backup / PITR drill - "121 checks ... 2,885 employees ... 10 seconds" | FEATURE-MATRIX 83 | Contradicted by CONTINUATION 204 (117 checks, 1,820 employees), and both are behind the current 123. |
| Growth - "the largest table reaches 7.2M rows against a 20M trigger" | FEATURE-MATRIX 87 | The artifact projects 2.16M for the largest table. |
| Pilot slice - "run takes 5.2 s and the whole cycle 19.4 s" | FEATURE-MATRIX 93 | Artifact: 6.2 s and 25.5 s. |
| Production login - "10/10" and "9/9" checks | FEATURE-MATRIX 71 | The tools (`tools/oidc-stand-in-check.mjs`, `tools/production-signin-check.mjs`) exist, but the counts were not re-run in this audit. |
| Worker - "chunks of 25 employees" | FEATURE-MATRIX 98 | Not verified in this audit (the fairness and kill drills are backed by artifacts). |
| Caching - "exactly two caches over tenant data" | FEATURE-MATRIX 84 | Not audited; no evidence either way was collected. |

---

## 7. What could not be checked at all (UNVERIFIABLE)

Deployed-system and external claims cannot be checked offline, and this audit had no AWS access,
no network and no browser:

1. **101 Terraform resources applied** (FEATURE-MATRIX 81) - needs the deployed state.
2. **Deployed check counts**: 39/40 (CONTINUATION 136, 745), 39/39 (567) and 20/20 (FEATURE-MATRIX 81) - needs AWS.
3. **Agentrail 59/100 (C)** and the 25/100 baseline (CONTINUATION 505-523, 573, 685) - an external scanner against the live URL.
4. **RDS restore drill 915 s, 68 tables, 0 differences, 121 checks** (CONTINUATION 138, 570) - needs AWS; also the 121 is stale against 123.
5. **44 migrations applied on RDS / 0049-0052 applied** (CONTINUATION 476, 743) - needs the deployed database; locally there are 50.
6. **The CloudFront deployment answers at `d2fra7jilxrhj8.cloudfront.net`**, the Cognito hosted UI is live, the callback names the deployment (CONTINUATION 394-397, 468-479, FEATURE-MATRIX 81).
7. **Images pushed to ECR and the three containers build** (CONTINUATION 132, 405) - no docker build allowed.
8. **Log retention 14 days and PITR 1 day as actually configured on AWS** - the tfvars say 14 and 1, the deployed values need AWS.
9. **The GitHub repository `github.com/shauryaojaswa/hrms-pilot` and the OIDC deploy role** (CONTINUATION 498-503).
10. **"A second tenant onboarded in under one business day"** (CONTINUATION 571) - the document itself says the clock has never been run by a second person.
11. **The 300-device-session SLO** (CONTINUATION 568) - no artifact for it was found.
12. **Parallel-run sign-off against the client's real incumbent file** (FEATURE-MATRIX 46, 95) - the rehearsal is synthetic.
13. **GitHub stars, versions and licences** in both OSS documents (e.g. OSS-TESTING 42-44, 105-107; OSS-CAPABILITY-RESEARCH many) - external facts read from the GitHub API on 19-20 Dec; no network here. Both documents do state a method for them, which is the right treatment.
14. **Statutory law correctness** - see section 5.
15. **The demo seed sign-in ids** (CONTINUATION 170-172, tenant `222baa86...`, user `1111...`) - they are not in the local database right now, and checking them means running the seed, which writes.
16. **The 26/26 E2E result and its 5.0 min duration** - the count of 26 test blocks was verified, the suite was not run (long E2E is out of scope).
17. **The two-suite isolation run** - not run.
18. **The "fourteen variables" production environment contract** (RUNBOOKS 89, CONTINUATION 275) - the task definitions carry 36 distinct environment names in total; the 14 is presumably a required subset, but I could not tie it to a check.

---

## Closing: what was corrected, what was not, and what cannot be verified here

**Corrected in place (21 Dec 2026, at HEAD `e43e14b`).** Each document now carries the correction
next to the original claim rather than replacing it silently.

- **`ALGORITHMS.md`** - the header no longer claims that every number was verified against primary
  sources; it says the numbers were last checked against the cited sources on 17 Dec 2026 and that
  the working notes were never committed, so the citations are the record. The Confidence column
  now has a definition (self-assessed: HIGH = primary source read and figure encoded; MEDIUM =
  secondary or unresolved; NOT ENCODED = no engine computation). The missing
  `STATE-RULES-RESEARCH-2026-12-17.md` is named as missing. Maternity is **NOT ENCODED** (only the
  `MATERNITY` attendance status exists) and Karnataka earned leave is **NOT VERIFIED** (no
  Karnataka-specific pack). The PT 20/2/14 split and the LWF 16-state figure are attributed to the
  uncommitted notes; the pack counts that the code does contain (32 PT packs / 31 codes, 39 LWF
  packs / 36 codes) are stated.
- **Counts** - the test count is now the measured `npx vitest run` result (**677 tests / 81 files**
  on 21 Dec 2026: 676 passed, 1 timed out in `readiness-pool.integration.test.ts`; that file passes
  3/3 in isolation). Migration counts are expressed as a command plus today's count
  (`Get-ChildItem db/migrations/*.sql` -> **50**; `node db/scripts/migrate.mjs --status` -> **50
  applied, 0 pending**). The RLS count is `npm run db:verify` -> **123 checks, 0 failures**. Web
  routes: **41** in the build manifest (35 static + 6 dynamic). Browser journeys: **26** `test(`
  blocks in 19 spec files. This was done in `FEATURE-MATRIX`, `CONTINUATION`, `OSS-TESTING-TOOLCHAIN`,
  `DELIVERY-PLAN`, `SUPPORT-OWNERSHIP`, `RPO-RTO`, `PHASE-5-PLAN`, `DRILLS`, `LOAD-TEST-REPORT` and
  `SECURITY-REVIEW`. These are the values at HEAD `e43e14b` on 21 Dec 2026. Migration `0054` (the
  notification outbox) landed while this documentation fix was running, so
  `Get-ChildItem db/migrations/*.sql` now returns 51 and the test count has moved too - which is why
  every count is written with the command that produces it. Re-run the commands rather than quoting
  these numbers.
- **Artifact-contradicted measurements** - `CONTINUATION` now prints the pilot artifact's timings
  (total **25,514 ms**, run **6,228 ms**), the noisy-neighbour artifact's **7,337** served previews
  and **1,209 ms** quiet p95, and the growth artifact's largest projection (**2,160,000** rows,
  `attendance_days`; 2,874,240 across four tables). The "SLOs closed - read p95 under 300 ms" row is
  now **partly met**: read p95 at 300 VUs is **1,229 / 1,571 / 2,013 ms** across the committed
  artifacts against the 300 ms target; only the 30-VU run passes (p95 161 ms; the harness's
  worst-endpoint target metric is 196 ms). The 300-device-session SLO has no artifact. The artifact
  named `payroll-clean.json` is not clean (755 errors, p95 57.3 s) and the document no longer says
  it is.
- **The non-existent route** - `RPO-RTO.md` now names `POST /v1/rule-packs` plus
  `POST /v1/rule-packs/requests/:id/approve`, and says the `/:code/versions` route does not exist.
- **The runbook field** - `RUNBOOKS.md` no longer asks the operator to read `failureReason` from
  `GET /v1/payroll/runs/:id` (the response is `{ run, results, lines, statements }` and `run` is a
  `RunSummary` with `blockers`/`warnings`, no `failureReason`). It reads the worker log and gives
  the SQL for `payroll_runs.failure_reason` where the reason is actually stored. `API-CONTRACT.md`
  said the same wrong thing and is corrected too.
- **`OSS-CAPABILITY-RESEARCH.md`** - the "verifiably absent" table keeps each original finding and
  records that PDF (`packages/payslip/src/pdf.ts`), `.xlsx` (`packages/importers/src/xlsx.ts`), the
  ESI spreadsheet (`buildEsiSpreadsheet` + `GET /v1/exports/esi.xlsx`), IFSC
  (`apps/api/src/common/ifsc.ts` + `data/IFSC.json`) and Nodemailer (`SmtpDeliveryAdapter`) have
  all landed.
- **The payslip PDF row** - still `PARTIAL`, but for the remaining real reason: the S3 document
  store now exists (`apps/api/src/release/s3-document-store.ts`) and the PDF renderer is tested;
  no real SMTP server has been exercised and the deployed stack has no mail configured.

**Not corrected, and why.**

- **The deployed check count (39/40 vs 39/39 vs 20 of 20)** - needs AWS access to re-run
  `tools/deployed-check.mjs`. The conflicting numbers are annotated where they appear rather than
  one being picked.
- **The migration count actually applied on RDS (44 at the last check)** - needs the deployed
  database; the repository count and the command are given instead.
- **The local restore drill's own numbers (117 checks / 1,820 employees vs 121 checks / 2,885
  employees)** - the drill was not re-run (it creates and drops a scratch database). The two
  descriptions conflict and both check counts predate today's 123; this is unsettled, not resolved.
- **Statutory law correctness** - I corrected the claims and the confidence semantics, not the
  rates. Whether each number is right against the Act remains an SME/counsel question.
- **`RPO-RTO`'s "no daily manual snapshot" row** - I could not establish whether a manual snapshot
  now exists, so it is left as written.
- **The PT "29 state vectors" (FEATURE-MATRIX) and the 20/2/14 split** - not derivable from the
  code; left attributed to the uncommitted research notes.

**Still unverifiable from inside this repository.** Everything that needs the deployed system or a
human: the AWS resource counts and deployed check results, the Cognito/CloudFront/OIDC deployment,
the ECR images, the Agentrail score, the RDS restore output (CONTINUATION records 915 s, but the
drill output is not committed), the client's parallel-run sign-off, bank/portal formats, the
biometric device, the external OSS metadata (stars, versions, licences), and the law itself. The
`ALGORITHMS.md` confidence labels are self-assessed; no external SME has reviewed them. The test
suite also has one timing-sensitive failure in the full run on this machine (the readiness-pool
liveness test) that passes in isolation - reported, not fixed, because this is a documentation task
and no test was changed.

