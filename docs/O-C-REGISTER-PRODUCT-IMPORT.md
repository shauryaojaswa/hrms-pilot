# Gate O-C evidence: real eligibility register through the product import API (24 Dec 2026)

## Scope and privacy boundary

- **File:** `Eligibility Registers.xlsx` read directly from `REAL_DATA_DIR` (`C:\Users\ojaswa\Downloads`). Never copied into the repo, fixtures, logs or prompts.
- **What is reported here:** aggregate row counts, machine `reason` codes, sheet indices (1..7, in workbook order) and byte sizes only. **No employee names, employee codes, Aadhaar, PAN, UAN, PF or bank numbers and no workbook cell values appear in this document or in script output.**
- **How it ran:** a temporary local tenant named `it_realreg_<ts>` (`provision_tenant`) with one test legal entity and one test work location (`MH`), against a real NestJS API process (`apps/api/src/main.ts`) on an isolated port. Requests went over HTTP with dev identity headers (`hr.view`, `hr.write`, unrestricted scope) — not direct service calls.
- **Cleanup:** `SELECT purge_tenant(tenantId)` in `finally` after the checks; verified `tenants` row count for the test id is 0. The workbook itself is never stored by the service (only `sha256` survives on a real batch; identifiers are encrypted before staging and Aadhaar is reduced to last4 + HMAC, and the staging rows were purged with the tenant).

## Run 1: preview -> commit -> retry commit -> exports

| Step | Result (measured) |
|---|---|
| Workbook parse (`parseOnboardingWorkbook` header check, earlier read-only diagnostic) | 7 sheets (`EMPLOYEE` x5: 54, 16, 33, 190, 15 rows; `APPRENTICE` x2: 2, 1 rows) = **311 rows** |
| `POST /v1/employee-imports?locationId=<uuid>` | HTTP **201**, `status: PREVIEWED`, counts `{ create: 287, update: 0, unchanged: 0, needsDecision: 12, rejected: 12 }` (sum = 311) |
| `POST /v1/employee-imports/:id/commit` (with `Idempotency-Key`) | HTTP **201**, `status: COMMITTED`, `alreadyCommitted: false`, **`created: 287`, `failed: 0`** (`failureCount: 0`), `needsDecision: 12`, `rejected: 12` |
| Second `POST .../:id/commit` with a **fresh** `Idempotency-Key` | HTTP **201**, `alreadyCommitted: true`, identical counts (`created: 287`) — **no second write** |
| Post-commit DB aggregates (owner SQL, counts only) | `employees` count **287**, `distinct employee_code` count **287** (every created employee has a unique code); `employment_type` breakdown: `REGULAR: 287` (no NAPS/NATS rows committed — see reject reasons below) |
| Import audit actions | `employee_import.previewed: 1`, `employee_import.committed: 1` |
| `GET /v1/employee-imports/:id/rows.xlsx` | HTTP **200**, **24,021 bytes**, ZIP magic `PK` valid |
| `GET /v1/employee-imports/:id/rejected.xlsx` | HTTP **200**, **4,102 bytes**, ZIP magic `PK` valid |

### Per-sheet preview outcomes (sheet index in workbook order; counts only)

| Sheet # | Parser kind | Total rows | CREATE | NEEDS_DECISION | REJECT |
|---:|---|---:|---:|---:|---:|
| 1 | EMPLOYEE | 54 | 44 | 2 | 8 |
| 2 | EMPLOYEE | 16 | 16 | 0 | 0 |
| 3 | EMPLOYEE | 33 | 25 | 8 | 0 |
| 4 | EMPLOYEE | 190 | 187 | 2 | 1 |
| 5 | EMPLOYEE | 15 | 15 | 0 | 0 |
| 6 | APPRENTICE | 2 | 0 | 0 | 2 |
| 7 | APPRENTICE | 1 | 0 | 0 | 1 |
| **Total** | | **311** | **287** | **12** | **12** |

### Why the non-CREATE rows did not commit (from `employee_import_rows.reason`, machine codes only)

`NEEDS_DECISION` (12 rows) — held for an explicit human decision, never guessed or auto-merged:

| Machine reason | Count |
|---|---:|
| `DUPLICATE_UAN` | 6 |
| `DUPLICATE_CODE_IN_FILE` | 4 |
| `DUPLICATE_PF_ACCOUNT` | 2 |

`REJECT` (12 rows) — refused at staging because a hard validation or identity rule failed:

| Machine reason | Count |
|---|---:|
| `BANK_ACCOUNT_FORMAT` | 4 |
| `CODE_MISSING_APPRENTICE` | 3 |
| `CODE_MISSING` | 2 |
| `AADHAAR_LENGTH` | 1 |
| `NAME_MISSING` | 1 |
| `PAN_FORMAT` | 1 |

Parser warnings surfaced honestly in preview (`issuesByCode`, none contain cell values):
`HELPER_COLUMN_IGNORED` 6, `DUPLICATE_PF_ACCOUNT` 8, `DUPLICATE_UAN` 6, `UNMAPPED_COLUMN_WITH_DATA` 2 (`KYC Status`, whose cells hold mobile numbers — deliberately never mapped by label, per `headers.ts`), `CREDENTIAL_COLUMN_IGNORED` 1 (a `Pass` header — password-like column refused), `TITLE_ROW_SKIPPED` 1, `HEADER_REPAIRED` 1 (non-text name heading repaired by position and flagged for check).

## What this proves — and what it does NOT prove for Gate O-C

**Proved (product pipeline works on the real file):**
1. All 7 sheets and all 311 rows are read and staged with per-sheet location choice; 287 rows preview `CREATE` and **all 287 commit to `employees` with 0 failures**.
2. Commit is idempotent under retry with a new `Idempotency-Key` (state-level `COMMITTED` replay, zero duplicate employees, `distinct_codes = 287`).
3. Operator row/rejected XLSX exports generate real, non-empty workbooks for this file.

**NOT proved — Gate O-C stays OPEN until the human steps happen:**
- **All 3 apprentice rows from the NAPS and NATS sheets were `REJECT`ed (`CODE_MISSING_APPRENTICE`):** those sheets carry no employee code for apprentices. Product never invents codes (`parse.ts` rule). Before apprentices can be onboarded from these sheets the company must decide their employee-code convention (assign codes in the source file or a company code-pattern rule) — an owner policy decision, not a silent guess.
- **12 `REJECT` rows need source-data corrections by the operator** (4 bank account formats, 1 Aadhaar length, 1 PAN format, 1 missing name, 2 missing codes) and **12 `NEEDS_DECISION` rows need explicit human resolution** (4 repeated codes within the file, 6 shared UANs, 2 shared PF accounts). The operator decision endpoint `POST /v1/employee-imports/:id/resolve` (`hr.write` unrestricted scope, `Idempotency-Key` support, all-or-nothing validation, 409 on committed batches) and the `Rows needing your decision` section on `/employees/import-v2` (buttons `Resolve row <n> as new`, `Link row <n> to <code>` where a candidate exists, `Skip row <n>`) are added in this batch. Rows with incomplete staged data (`data` empty / missing code or name, e.g. `DUPLICATE_CODE_IN_FILE`) refuse `CREATE_NEW`/`LINK_TO_EXISTING` with 400 `ROW_DATA_INCOMPLETE_CANNOT_APPLY` — fix the workbook and re-preview rather than guessing.
- Gate O-C's own wording still requires **the real register imported into the actual company product and checked by the owner, the owner's HR using the missing-document report themselves, and a signed-off parallel payroll run**. This local test-tenant proof does not substitute for those human sign-offs.
