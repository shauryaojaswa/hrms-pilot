# OSS capability research - functional additions for the HRMS/payroll product

**Date:** 20 December 2026
**Repository commit read:** `0d2694d5e6a3e51beb0f599f48b90dff3a09f94f` (the HEAD when the research
started; another agent committed `6bdcf78` while this report was being written - this report did not
read that commit's changes)
**Scope:** free, open-source (GitHub) software and free Product Hunt launches that add **real
capability** to this deployed Indian HRMS/payroll product. This is a functional report, not another
testing-tool report: the shortlist of `docs/OSS-TESTING-TOOLCHAIN.md` (fast-check, squawk,
Semgrep + Gitleaks) is already being implemented and is deliberately not re-proposed.

**Method.** Every GitHub fact below was read from the GitHub API on 20 Dec 2026 (licence, stars,
last push, latest release); every npm version from `registry.npmjs.org`; every repository-specific
claim from reading this repository at the commit above. Facts that could not be checked are marked
**unverified** rather than guessed. No package was installed and no Docker image was run (the brief
forbids it), so integration snippets are proposals grounded in each project's documented API, not
executed code.

---

## 0. Ground truth: what exists, so nothing below duplicates it

| Already in the repo | Evidence |
|---|---|
| Playwright journeys, axe-core accessibility | `apps/web/package.json` (`@playwright/test`, `@axe-core/playwright`) |
| fast-check property tests, squawk migration lint | root `package.json` (`fast-check ^5.0.1`, `squawk-cli ^2.75.0`) |
| Semgrep tenancy rules, Gitleaks secret scan | `tools/testing/semgrep-lint.mjs`, `tools/testing/gitleaks-scan.mjs` |
| Tenant-isolation proof (RLS), restore drill | `db/scripts/verify-rls.mjs`, `db/scripts/restore-drill.mjs` |
| Trivy image/lockfile scanning, `npm audit` | `.github/workflows/ci.yml` |
| Structured JSON logs, CloudWatch dashboard + 7 metric alarms (one SNS topic) | `docs/FEATURE-MATRIX.md` §3 |
| Payslip as HTML/text/JSON | `packages/payslip/src/index.ts` exports `renderPayslipHtml`, `renderPayslipText` (a PDF renderer was added after this report - see below) |
| CSV importers (employees, salary, attendance, bank, TDS) | `packages/importers/src/{csv,excel}.ts` - `excel.ts` is "CSV saved from Excel"; a real `.xlsx` reader was added after this report (`xlsx.ts`) |
| Hand-written bank CSV/pipe files (HDFC/SBI/ICICI/AXIS) | `apps/api/src/bank/*.ts` |
| Statutory exports: ECR text, ESI CSV, 24Q text feed | `apps/api/src/exports/export-builders.ts` (the ESI `.xlsx` workbook was added after this report) |
| Hand-rolled SMTP delivery (raw socket) | `apps/api/src/release/release-channel.ts` lines 41-85 - replaced by the Nodemailer adapter after this report |
| Audit hash chain + verification | `apps/api/src/audit`, `/v1/audit/verify` |

### What was verifiably absent when this report was written - and what has landed since

This table was true at the commit the report read (`0d2694d`). On 21 Dec 2026 (HEAD `e43e14b`) five
of these gaps are closed; each row keeps the original finding and names the file that proves it now.
The remaining rows were not re-checked.

| Missing capability (at `0d2694d`) | Verified how (then) | Status 21 Dec 2026 |
|---|---|---|
| A PDF renderer anywhere in the product | repo-wide search for `pdf` outside `node_modules`/`docs` finds only the web print helper, `ARCHITECTURE.md`, a migration column and IAM policy text. The FEATURE-MATRIX row calls the PDF `DONE`, but no renderer exists at this commit: `packages/payslip` emits HTML/text/JSON and the file adapter writes `.html` (`release-channel.ts:35`). Treat the PDF as a gap. | **LANDED** - `packages/payslip/src/pdf.ts` (`renderPayslipPdf`, PDFKit), tested by `payslip-pdf.test.ts`; `GET /v1/payroll/payslips/:id/pdf` |
| `.xlsx` reading (real Excel workbooks) | `packages/importers/src/excel.ts` header: "Excel export importer (CSV saved from Excel)" | **LANDED** - `packages/importers/src/xlsx.ts` (read-excel-file), `POST /v1/importers/xlsx` |
| A real spreadsheet writer for the ESI file | `export-builders.ts` returns `csvFile(...)` for ESI, while the matrix says the portal wants an `.xls` with 6 columns | **LANDED** - `buildEsiSpreadsheet` in `apps/api/src/exports/export-builders.ts` (write-excel-file), `GET /v1/exports/esi.xlsx` |
| IFSC directory validation | only the regex `^[A-Z]{4}0[A-Z0-9]{6}$` (`apps/api/src/employees/employees.service.ts:404`, `apps/api/src/importers/importers.service.ts:289`) | **LANDED** - `apps/api/src/common/ifsc.ts` validates against the bundled `apps/api/src/common/data/IFSC.json` |
| OpenAPI document | no `openapi`/`swagger` reference in `apps`, `packages` or `tools` | not re-checked |
| Cross-service request trace | `docs/FEATURE-MATRIX.md` observability row: "a request trace across services" is the listed gap | not re-checked |
| Authenticated DAST | only SAST/secret/container scanning is in CI | not re-checked |
| MCP / agent interface | `apps/web/public/.well-known/ard.json`, `llms.txt` exist; no MCP server | not re-checked |
| SMTP with TLS/AUTH/MIME | `release-channel.ts` speaks raw SMTP verbs over a plain socket | **LANDED** - `SmtpDeliveryAdapter` in `apps/api/src/release/release-channel.ts`, built on Nodemailer |

---

## 1. Shortlist (adopt in this order)

| # | Tool | Licence | What it adds here | Effort |
|---|------|---------|-------------------|--------|
| 1 | [Nodemailer](https://github.com/nodemailer/nodemailer) | MIT (npm: MIT-0) | Real SMTP delivery (TLS, AUTH, MIME, attachments) so a released payslip can be **emailed** instead of written as `.html`; replaces the raw-socket adapter | 1-2 h |
| 2 | [ifsc](https://github.com/razorpay/ifsc) dataset | MIT | Validates an employee's IFSC against the RBI-derived directory instead of a regex - bank files stop carrying plausible-but-nonexistent branch codes | 2-4 h |
| 3 | [read-excel-file](https://github.com/catamphetamine/read-excel-file) + [write-excel-file](https://github.com/catamphetamine/write-excel-file) | MIT | Genuine `.xlsx` import (HR teams send Excel, not CSV) and a real spreadsheet for the ESI statutory file | 1-2 d |
| 4 | [PDFKit](https://github.com/foliojs/pdfkit) | MIT | A real payslip PDF from the existing `PayslipModel` - the gap the HTML print path leaves | 1-2 d |
| 5 | [OpenTelemetry JS](https://github.com/open-telemetry/opentelemetry-js) | Apache-2.0 | A request trace across API -> Postgres -> worker, the exact observability gap the matrix names | 1-2 d |
| 6 | [@nestjs/swagger](https://github.com/nestjs/swagger) (pin `^11`) | MIT | Emits an OpenAPI document from the existing controllers - a machine-readable contract, and the prerequisite for Schemathesis from the earlier report | 1-2 d |
| 7 | [OWASP ZAP](https://github.com/zaproxy/zaproxy) | Apache-2.0 | Authenticated DAST against the deployed app (BOLA/IDOR and header checks at the HTTP layer), complementing Semgrep's static rules | 1-2 d |

The order is value per hour, not importance: 1 and 2 are hours, 3-7 are days.

**Since this report:** items 1-4 (Nodemailer, the IFSC directory, the `.xlsx` reader/writer and
PDFKit) have been adopted - see §0 for the files. The recommendations below are kept as the
research record; where they say "currently", read it as "at `0d2694d`".

---

## 2. The recommended tools in detail

### 2.1 Nodemailer - real email delivery

- **GitHub:** https://github.com/nodemailer/nodemailer · **npm:** `nodemailer` 10.6.8 · **Licence:** MIT
  in the LICENSE file, MIT-0 in the npm metadata · **Runtime:** Node (ESM + CJS).
- **Maintenance (verified 20 Dec 2026):** 17,722 stars, pushed 2026-12-19, latest release `v10.6.8`
  (2026-12-19), not archived.
- **What it adds to THIS product:** `apps/api/src/release/release-channel.ts` currently opens a raw
  TCP socket and speaks `EHLO`/`MAIL FROM`/`RCPT TO`/`DATA` by hand. It has no TLS, no SMTP AUTH, no
  MIME encoding and no attachments - so a released payslip is an HTML body at best and a `.html`
  file on disk at worst (`FileDeliveryAdapter`, line 35). Nodemailer gives the release channel a
  real transport and, with the PDF from §2.4, an actual payslip attachment. This is the smallest
  change on the list with the largest user-visible effect.
- **Install:**

  ```powershell
  npm install nodemailer --workspace @hrms/api
  ```

- **How it plugs in** (replaces `SmtpDeliveryAdapter.send`):

  ```ts
  // apps/api/src/release/release-channel.ts
  import nodemailer, { type Transporter } from 'nodemailer';

  export class SmtpDeliveryAdapter implements DeliveryAdapter {
    readonly name = 'smtp';
    private readonly transport: Transporter;
    constructor(opts: { host: string; port: number; user?: string; pass?: string }) {
      this.transport = nodemailer.createTransport({
        host: opts.host,
        port: opts.port,
        secure: opts.port === 465,
        auth: opts.user ? { user: opts.user, pass: opts.pass } : undefined,
      });
    }
    async send(d: ReleaseDelivery) {
      const info = await this.transport.sendMail({
        from: process.env.MAIL_FROM ?? 'noreply@hrms',
        to: d.recipient,
        subject: d.subject,
        html: d.body,
        attachments: d.attachments, // add `attachments?: { filename; content: Buffer }[]` to ReleaseDelivery
      });
      return { providerMessageId: info.messageId };
    }
  }
  ```

- **Cost/effort:** 1-2 h. **Risk:** low. One behavioural change: a real server now rejects a bad
  recipient synchronously (the current code treats any `2xx`/`3xx` as success), which is better but
  will make previously "successful" sends fail loudly - which is the point.

### 2.2 ifsc - validate IFSC against the real directory

- **GitHub:** https://github.com/razorpay/ifsc · **Licence:** MIT · **Data:** RBI NEFT/RTGS IFSC lists,
  NPCI NACH member lists (stated in its README).
- **Maintenance (verified 20 Dec 2026):** 399 stars, pushed 2026-12-13, latest release `v2.0.62`
  (2026-09-01) with assets `IFSC.csv`, `IFSC.json`, `banks.json`, `by-bank.tar.gz` - so the data is
  downloadable as a release artifact and can be validated **offline**.
- **What it adds to THIS product:** today an IFSC is accepted if it merely *looks* like one
  (`employees.service.ts:404`, `importers.service.ts:289`), and `bank.service.ts` then writes it into
  a bank batch. An IFSC with a valid shape but a closed/renamed branch produces a salary payment the
  bank rejects after the payroll is locked. The dataset turns the regex into "this branch exists,
  in this bank".
- **Install:** no package needed for the data path (the npm `ifsc` 2.0.50 package is a CJS
  validator/API client that depends on the deprecated `request`; prefer the dataset). Vendor the
  release JSON:

  ```powershell
  # once per refresh: download the release asset
  gh release download v2.0.62 --repo razorpay/ifsc --pattern IFSC.json --dir packages/india-bank/data
  ```

- **How it plugs in:**

  ```ts
  // packages/india-bank/src/ifsc.ts  (new small package, or apps/api/src/reference/ifsc.ts)
  import directory from '../data/IFSC.json' with { type: 'json' };

  export function lookupIfsc(ifsc: string): { bank: string; branch: string } | null {
    const entry = (directory as Record<string, { bank: string; branch: string }>)[ifsc.trim().toUpperCase()];
    return entry ?? null;
  }
  ```

  Call it after the regex in `employees.service.ts` (reject an unknown code at account creation) and
  in `bank.service.ts` before a batch is built (a `WARNING`, not a blocker, if the directory is
  older than the batch).

- **Cost/effort:** 2-4 h. **Risk:** the dataset is a snapshot; a newly opened branch would be
  "unknown". Treat unknown as a warning on the bank-batch path and refresh the JSON with the release.
  The older npm package is not recommended (CJS, deprecated `request` dependency).

### 2.3 read-excel-file + write-excel-file - real Excel in, real spreadsheet out

- **GitHub:** https://github.com/catamphetamine/read-excel-file ·
  https://github.com/catamphetamine/write-excel-file · **Licence:** MIT (both) · **Runtime:**
  TypeScript, Node and browser.
- **Maintenance (verified 20 Dec 2026):** read-excel-file 331 stars, pushed 2026-12-19, npm
  `9.3.30`; write-excel-file 36 stars, pushed 2026-12-19, npm `4.1.21`. No GitHub releases; the npm
  packages are the releases.
- **What it adds to THIS product:**
  1. **Import.** `packages/importers/src/excel.ts` is explicitly a CSV parser for "CSV saved from
     Excel". An HR team's actual file is `.xlsx` with typed cells (dates, numbers, blank rows), and
     asking them to re-save as CSV is where quoting and rupee/paise mistakes enter. `readSheet`
     returns typed rows; `parseData(rows, schema)` returns `{ objects, errors }` with row-level
     errors, which fits the existing `ImportResult { errors: { row, message }[] }` shape.
  2. **Export.** The ESI file is emitted as CSV (`export-builders.ts`), while the matrix says the
     ESIC portal wants an `.xls` with 6 columns. `write-excel-file/node` produces a real workbook
     (`.xlsx`).
- **Install:**

  ```powershell
  npm install read-excel-file --workspace @hrms/importers
  npm install write-excel-file --workspace @hrms/api
  ```

- **How it plugs in:**

  ```ts
  // packages/importers/src/xlsx.ts  (new)
  import { readSheet } from 'read-excel-file/node';
  import { importRecords } from './excel.js'; // refactor: importExcel(csv) = importRecords(toObjects(parseCsv(csv)))

  export async function importXlsx(file: string | Buffer) {
    const rows = await readSheet(file); // string[][] with real cell types
    return importRecords(rows);
  }
  ```

  ```ts
  // apps/api/src/exports/export-builders.ts - the ESI builder
  import writeExcelFile from 'write-excel-file/node';

  export async function buildEsiSpreadsheet(run: ExportRun): Promise<ExportFile> {
    const data = esiRows(run); // the same rows the CSV builder already computes
    const buffer = await writeExcelFile(data, { sheet: 'ESI' });
    return {
      filename: `esi_${periodLabel(run)}.xlsx`,
      contentType: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
      content: buffer, // ExportFile.content must accept Buffer as well as string
    };
  }
  ```

- **Cost/effort:** 1-2 d (the refactor of `excel.ts` into records + two front doors, plus making
  `ExportFile` binary-capable). **Risk:** `write-excel-file` writes `.xlsx`, not legacy BIFF8 `.xls`.
  Whether the ESIC portal accepts `.xlsx` (or an `.xls`-named SpreadsheetML 2003 XML) is
  **unverified** - it needs the portal, which is an external blocker in the matrix either way. Do not
  adopt ExcelJS instead "because it is bigger": see §5.

### 2.4 PDFKit - a real payslip PDF

- **GitHub:** https://github.com/foliojs/pdfkit · **npm:** `pdfkit` 0.21.0 · **Licence:** MIT ·
  **Runtime:** JavaScript (Node + browser), CJS with an `exports` map.
- **Maintenance (verified 20 Dec 2026):** 10,749 stars, pushed 2026-12-18, latest release `v0.21.0`
  (2026-11-20), not archived.
- **What it adds to THIS product:** `packages/payslip` already has the right model
  (`PayslipModel`: earnings/deductions/employer/informational lines, totals, statutory breakdown,
  attendance factor) and three renderers (HTML, text, and JSON via the controller). A fourth
  renderer, `renderPayslipPdf(model)`, closes the actual gap: a downloadable, emailable, archivable
  PDF with no browser. It also makes the existing claim in `html.ts` ("this document is emailed and
  downloaded as an attachment") true.
- **Install:**

  ```powershell
  npm install pdfkit --workspace @hrms/payslip
  npm install --save-dev @types/pdfkit --workspace @hrms/payslip
  ```

- **How it plugs in:**

  ```ts
  // packages/payslip/src/pdf.ts (new), exported from index.ts
  import PDFDocument from 'pdfkit';
  import { formatINR, paise } from '@hrms/money';
  import type { PayslipModel } from './model.js';

  export function renderPayslipPdf(model: PayslipModel): PDFKit.PDFDocument {
    const doc = new PDFDocument({ size: 'A4', margin: 40 });
    doc.fontSize(14).text(model.company.name);
    doc.fontSize(10).text(
      `${model.period.label}  ·  ${model.employee.fullName} (${model.employee.employeeCode})`,
    );
    let y = doc.y + 12;
    for (const line of model.earnings) {
      doc.text(line.label, 40, y, { width: 300 });
      doc.text(formatINR(paise(line.amountPaise)), 400, y, { width: 150, align: 'right' });
      y += 16;
    }
    // ... deductions, employer contributions, net; then the statutory block and the warnings
    return doc;
  }
  ```

  In the worker: collect the document into a `Buffer` (or pipe it to a temp file) and upload it to S3
  under the existing `pdf_s3_key` column; in `release.service.ts`, pass the buffer to the Nodemailer
  attachment from §2.1.

- **Cost/effort:** 1-2 d (a table layout helper, the net-in-words line, the statutory block). **Risk:**
  - The rupee sign `₹` and Indian-language names are **not** in PDFKit's standard Helvetica: embed a
    Unicode TTF (e.g. Noto Sans) with `doc.registerFont`.
  - PDFKit writes a creation date into the document info by default; the repo cares about
    determinism (input/output hashes), so pin the document info if the PDF must be byte-identical.
    Verify the exact option in the installed version.
  - Alternatives, same licence family: `pdfmake` 0.3.16 (MIT, declarative tables on PDFKit) and
    `@react-pdf/renderer` 4.9.2 (MIT, React components). Both are maintained; PDFKit is the smallest
    dependency with the most direct API. `pdf-lib` is **not** recommended (last push 2024-07-17).

### 2.5 OpenTelemetry JS - one trace across API, database and worker

- **GitHub:** https://github.com/open-telemetry/opentelemetry-js · **Licence:** Apache-2.0 ·
  **Runtime:** Node/TypeScript.
- **Maintenance (verified 20 Dec 2026):** 3,562 stars, pushed 2026-12-19, latest release `v3.2.0`
  (2026-12-16). npm: `@opentelemetry/sdk-node` 0.303.0, `@opentelemetry/auto-instrumentations-node`
  0.85.0, `@opentelemetry/exporter-trace-otlp-http` 0.303.0 (all Apache-2.0).
- **What it adds to THIS product:** the FEATURE-MATRIX observability row explicitly lists "a request
  trace across services" as the remaining gap. The product already logs one JSON object per line with
  a request id echoed to the worker; OTel adds the parent/child relationship (HTTP span -> Postgres
  span -> worker span) that a log line cannot express, and it is the standard every collector
  understands.
- **Install:**

  ```powershell
  npm install @opentelemetry/sdk-node @opentelemetry/auto-instrumentations-node @opentelemetry/exporter-trace-otlp-http --workspace @hrms/api
  ```

- **How it plugs in:**

  ```ts
  // apps/api/src/tracing.ts - imported FIRST in main.ts, before Nest boots
  import { NodeSDK } from '@opentelemetry/sdk-node';
  import { getNodeAutoInstrumentations } from '@opentelemetry/auto-instrumentations-node';
  import { OTLPTraceExporter } from '@opentelemetry/exporter-trace-otlp-http';

  export const sdk = new NodeSDK({
    traceExporter: new OTLPTraceExporter({ url: process.env.OTEL_EXPORTER_OTLP_ENDPOINT }),
    instrumentations: [getNodeAutoInstrumentations()],
  });
  sdk.start();
  ```

  The service name comes from `OTEL_SERVICE_NAME=hrms-api` (and `hrms-worker` in
  `apps/worker/src/main.ts`, which gets the same file). Add the existing request id as a span
  attribute where the logger already knows it, so a log line and a trace can be joined.

- **Cost/effort:** 1-2 d including a collector. **Risk:** overhead and noise - sample
  (`OTEL_TRACES_SAMPLER=parentbased_traceidratio`, ratio ~0.1) and exclude health-check spans. For a
  backend, any OTLP collector works: Grafana Alloy/Tempo or OpenObserve self-hosted (AGPL-3.0, see
  §6), or the AWS ADOT collector into X-Ray. Do not embed an AGPL backend in the product; run it as
  internal ops.

### 2.6 @nestjs/swagger (pin ^11) - a real OpenAPI document

- **GitHub:** https://github.com/nestjs/swagger · **Licence:** MIT · **Runtime:** TypeScript/NestJS.
- **Maintenance (verified 20 Dec 2026):** 1,909 stars, pushed 2026-12-20, npm latest `12.1.3`.
  **Version trap:** 12.x declares `@nestjs/common ^12.0.0`, but this repo is on NestJS `^11.0.0`.
  Install `11.2.5`, whose peer is `@nestjs/common ^11.0.1`.
- **What it adds to THIS product:** there is no OpenAPI document anywhere (`docs/architecture/API-CONTRACT.md`
  is prose). A generated `openapi.json` gives clients and agents a machine-readable contract, and it
  is the missing prerequisite for Schemathesis (shortlisted in `docs/OSS-TESTING-TOOLCHAIN.md` §2.3,
  which had to budget 2-5 days for the spec).
- **Install:**

  ```powershell
  npm install @nestjs/swagger@^11 --workspace @hrms/api
  ```

- **How it plugs in:**

  ```ts
  // apps/api/src/main.ts, after the app is created
  import { DocumentBuilder, SwaggerModule } from '@nestjs/swagger';

  const config = new DocumentBuilder().setTitle('HRMS API').setVersion('1').addBearerAuth().build();
  const document = SwaggerModule.createDocument(app, config);
  SwaggerModule.setup('v1/docs', app, document);
  // and/or write document to openapi.json in a build script for Schemathesis
  ```

- **Cost/effort:** 1-2 d. **Risk:** the DTOs are hand-written classes/interfaces, so the generated
  document is thin until the models carry `@ApiProperty` (or `@nestjs/swagger`'s CLI plugin is
  enabled in `nest-cli.json`, if one is added). The peer list also includes `class-validator` /
  `class-transformer`, which this repo does not use - they are only needed for the full decorative
  workflow, not for document generation.

### 2.7 OWASP ZAP - authenticated DAST

- **GitHub:** https://github.com/zaproxy/zaproxy · **Licence:** Apache-2.0 · **Runtime:** Java
  (distributed as a Docker image, the desktop app and CLI scripts).
- **Maintenance (verified 20 Dec 2026):** 16,519 stars, pushed 2026-12-17, latest release `v2.17.1`
  (2026-11-29), not archived.
- **What it adds to THIS product:** the CI has SAST (Semgrep), secrets (Gitleaks) and container
  scanning (Trivy), but nothing ever speaks HTTP to the running app. ZAP does: missing security
  headers, cookie flags, CORS mistakes, reflected/stored XSS, and - with an authenticated context -
  broken object-level authorization against `/v1/employees/:id` and `/v1/payroll/runs/:id`, which is
  the API-layer twin of what `verify-rls.mjs` proves in the database.
- **Install/run:** Docker is the supported distribution:

  ```powershell
  docker run --rm -t ghcr.io/zaproxy/zaproxy:stable zap-baseline.py `
    -t https://d2fra7jilxrhj8.cloudfront.net -J zap-baseline.json
  ```

  For an authenticated scan, supply a context file with the session cookie (the app is
  cookie-based, HttpOnly) and use `zap-full-scan.py -n context.conf`, or the automation framework
  YAML. Exact flags are version-dependent: confirm with `zap-baseline.py -h` before wiring CI.

- **Cost/effort:** 1-2 d. **Risk:** an active scan **mutates data** (it submits forms and follows
  links). Point it at a disposable tenant on a staging stack with a read-only role, never at the
  pilot with real payroll. The baseline scan is passive and safe; the full scan is not.

---

## 3. Second wave (good fit, adopt after the shortlist)

| Tool | Licence / verified activity | Concrete use here |
|---|---|---|
| [MCP TypeScript SDK](https://github.com/modelcontextprotocol/typescript-sdk) | MIT/Apache-2.0 transition; npm `@modelcontextprotocol/sdk` 1.32.3 (MIT) | An HRMS MCP server exposes read-only tools ("list employees", "get payslip", "leave balance") behind the same session auth. The repo already publishes `ard.json` + `llms.txt`, so this is the next agent-readiness step, not a new direction. **Note:** GitHub's latest release is `v2.6.0` but npm's latest is 1.32.3 - the two version lines could not be reconciled; install 1.32.3 and read its docs. |
| [Uptime Kuma](https://github.com/louislam/uptime-kuma) | MIT; 95,743 stars; release 2.5.13 (2026-12-01) | An external black-box check of CloudFront and `/health/ready`. `docs/FEATURE-MATRIX.md` §7 says the eight CloudWatch alarms publish to a topic with **no subscriber**; an independent monitor is a real stopgap until the subscriber exists. |
| [eslint-plugin-jsx-a11y](https://github.com/jsx-eslint/eslint-plugin-jsx-a11y) | MIT; 3,633 stars; release v6.10.2 (2025-01-05) | Static a11y rules on the Next.js pages, catching at author time what axe-core finds at runtime. Effort includes adding ESLint itself - the repo has no ESLint config today. |
| [GlitchTip](https://github.com/burke-software/GlitchTip) | MIT (GitHub mirror; canonical repo is on GitLab); 216 stars; mirror pushed 2026-02-10 | Self-hosted error tracking (Sentry-compatible SDKs) if the CloudWatch logs are not enough. Verify the GitLab repo's current activity first - the GitHub mirror is not the source of truth. |
| [OpenObserve](https://github.com/openobserve/openobserve) or [Loki](https://github.com/grafana/loki) + [Grafana](https://github.com/grafana/grafana) | AGPL-3.0; 23,462 / 29,625 / 78,624 stars; all active | Self-hosted log search and dashboards if CloudWatch Logs Insights stops being enough. Deploy as internal ops tooling only: AGPL is fine for running an unmodified service, but embedding it in the product would carry obligations. |
| [zod](https://github.com/colinhacks/zod) | MIT; 44,624 stars; v4.6.7 (2026-10-12) | Schema validation for import rows and API DTOs; today validation is hand-written in every service. Pairs with the `.xlsx` importer's `parseData` errors. |
| [csv-parse](https://github.com/adaltas/node-csv) | MIT; 4,290 stars; npm 7.0.3 | RFC 4180 strictness, streaming and per-row errors for the hand-rolled parser in `packages/importers/src/csv.ts`. Low value until import files get large. |
| [fast-xml-parser](https://github.com/NaturalIntelligence/fast-xml-parser) + [iso20022.js](https://github.com/svapnil/iso20022.js) | MIT; 3,151 / 394 stars; active | Only if bank XML (camt.053 statement, pain.001) becomes a real input. Today every bank file is CSV/pipe text, so this is preparation, not a gap. |
| [pain001](https://github.com/sebastienrousseau/pain001) / [bankstatementparser](https://github.com/sebastienrousseau/bankstatementparser) | Apache-2.0; 49 / 67 stars; active | ISO 20022 generation/XSD validation and BAI2/MT940/CAMT statement parsing for disbursement reconciliation. Python sidecar - only worth it when a bank actually asks for pain.001 or sends a statement file. |
| [postgres_exporter](https://github.com/prometheus-community/postgres_exporter) | Apache-2.0; v0.21.1 (2026-11-18) | Query-level Postgres metrics. CloudWatch already covers CPU/storage, so this is for the query-latency and connection-pool story, not a replacement. |

---

## 4. Indian payroll / statutory correctness - the honest finding

This was the highest-priority research question and the answer is negative, so it is stated plainly:
**no adoptable open-source Indian statutory engine exists.** GitHub searches on 20 Dec 2026 for
EPFO, ECR generators, Indian payroll, professional tax, PF/ESI calculators, Form 24Q and FVU return
only toy projects (0-5 stars, no tests, no maintenance) or full applications under copyleft.

| Project | Verified facts (20 Dec 2026) | Why it cannot close the ~20 unverified rules |
|---|---|---|
| [frappe/hrms](https://github.com/frappe/hrms) (Frappe HR) | GPL-3.0; 9,306 stars; pushed 2026-12-19; India regional code at `hrms/regional/india` (salary components JSON, `utils.py` with HRA exemption) | It is a whole GPL-3.0 application, not a library: code cannot be linked into this proprietary product. It can be read manually as a cross-check, but that is a legal-review activity, not an adoption. Its India code seen here is HRA-exemption logic, not a statutory slab engine. |
| [horilla/horilla-hr](https://github.com/horilla/horilla-hr) | LGPL-2.1; 1,570 stars; pushed 2026-12-19 | Another full HRMS (Django); it duplicates attendance/leave/payroll modules this product already has, and I found no evidence of Indian statutory packs in the repo description. It adds nothing the product lacks. |
| [odoO/odoo](https://github.com/odoo/odoo) `l10n_in` | AGPL/LGPL mix (NOASSERTION); 56,590 stars | `addons/l10n_in` exists but `addons/l10n_in_hr_payroll` returns 404 in the community repo - the India payroll localisation is not in the community tree (it may be enterprise). Not usable. |
| [Abeta-dev/go-fintech-india](https://github.com/Abeta-dev/go-fintech-india) | MIT; 0 stars; pushed 2026-12-19; has `docs/PAYROLL_STATUTORY.md`, `payroll_epf_esic.go`, `payroll_tds24q.go` | Looks relevant, but its documented EPF constants are **₹15,000 ceiling and ₹1,250 EPS cap**, which contradict this repo's verified post-Sep-2026 values (₹25,000 ceiling, ₹2,083 EPS cap - `docs/ALGORITHMS.md` §2). It is an unproven project carrying stale law; using it as an oracle would inject errors. |
| [resilient-tech/india-compliance](https://github.com/resilient-tech/india-compliance) | GPL-3.0; 296 stars; pushed 2026-12-19 | GST e-invoice/e-way-bill/returns for ERPNext - a different tax domain from salary TDS, and GPL. |
| EPFO ECR generators (e.g. `RonitRajSinha/epfo-ecr-generator-`) | 0 stars, no licence, no tests | The ECR `#~#` layout is already implemented here (`export-builders.ts`, `ECR_DELIMITER`); these projects add nothing that the portal validation would not. |

**Conclusion:** the only way to close the unverified statutory rules is still the payroll SME, tax
counsel and the portal dry-runs listed in `docs/FEATURE-MATRIX.md` §7 - no OSS substitutes for
them. The best use of the projects above is as an independent *reading* source during SME review,
not as a dependency.

**Bank file formats, same honesty:** Indian bank bulk-payment templates (HDFC/SBI/ICICI/AXIS) are
not public standards, so no OSS project validates them - the IFSC dataset (§2.2) is the one real
improvement available. ISO 20022 tooling (`pain001`, `iso20022.js`) is for the future RBI message
migration, not for the current NACH/CSV files; NACH generators on GitHub are 0-star projects. The
bank-template gap remains an external blocker.

---

## 5. Tools looked at and rejected (one line each)

| Tool | Licence / activity | Why not, for this repo |
|---|---|---|
| [exceljs](https://github.com/exceljs/exceljs) | MIT; 15,537 stars; last push 2025-01-21; last release v4.4.0 (2023-10-19) | Effectively unmaintained; read/write-excel-file are active and smaller. |
| [SheetJS](https://github.com/SheetJS/sheetjs) | Apache-2.0; 36,339 stars; last push 2024-04-18 | The project moved off GitHub/npm to its own CDN; supply-chain and update-path risk. |
| [pdf-lib](https://github.com/Hopding/pdf-lib) | MIT; 8,729 stars; last push 2024-07-17 | No maintenance since 2024; PDFKit is active. |
| [Gotenberg](https://github.com/gotenberg/gotenberg) | MIT; 13,821 stars; v9.16.0 | Adds a whole container service just to render HTML; ADR-14 already chose a Chromium path inside the worker. |
| [WeasyPrint](https://github.com/Kozea/WeasyPrint) | BSD-3-Clause; 9,859 stars; v70.0 | Python sidecar in a Node stack; not worth it for a payslip. |
| [Typst](https://github.com/typst/typst) | Apache-2.0; 57,973 stars; v0.15.1 | New template language for a document that already has a model and three renderers. |
| [Carbone](https://github.com/carboneio/carbone) | Source-available (Timescale-inspired custom licence), not OSI | Licence conflict; not open source. |
| [Sentry](https://github.com/getsentry/sentry) | FSL-1.1-Apache-2.0 | Not open source (source-available); self-hosting it would violate the brief's "open source" requirement. |
| [CASL](https://github.com/stalniy/casl) | MIT; 7,140 stars; active | The product's authorization is role + scope enforced in SQL; a JS ability library would duplicate it and move the decision out of the database, which is weaker. |
| [CybeDefend](https://github.com/CybeDefend/cybedefend) | AGPL-3.0; 587 stars; pushed 2026-12-18 | Overlaps Semgrep + Gitleaks + Trivy already being wired; a platform, not a library; AGPL. |
| [ReadyHai](https://github.com/deziss/readyhai) | AGPL-3.0; 0 stars | Bundles the same scanners, unproven, AGPL. |
| Toolip Security | PolyForm Noncommercial 1.0.0 | Noncommercial licence - not usable in a commercial product. |
| [Horilla](https://github.com/horilla/horilla-hr) | LGPL-2.1; 1,570 stars | Duplicates the product's own HR modules; no verified Indian statutory packs. |
| [Forme](https://www.formepdf.com/) (`@formepdf/core`) | MIT on npm (per vendor); no official GitHub repo verified | HTML-to-PDF without a browser is attractive, but with no verifiable repository its maintenance cannot be assessed; revisit if a repo appears. |
| [pdfpost](https://github.com/andyshrx/pdfpost) | MIT; 16 stars | A wrapper around Gotenberg - same container objection, fewer stars. |
| [mintpdf](https://github.com/TrendTweekers/mintpdf) | MIT; 1 star | Too early. |
| [ken3stokes/BAI2-Parser](https://github.com/ken3stokes/BAI2-Parser) | MIT; 1 star; last push 2024-06 | Too small to trust with bank reconciliation. |
| [recurin](https://github.com/annmary-ann/recurin) | Apache-2.0; 0 stars | e-NACH/UPI subscription billing, unproven - and it is a billing engine, not a bank-file validator. |
| [plsql-neft-batch-engine](https://github.com/niteshprakash-tech/plsql-neft-batch-engine) | MIT; 0 stars | Oracle PL/SQL - wrong stack (the product is Postgres/TypeScript). |
| [chronark/...] - see `docs/OSS-TESTING-TOOLCHAIN.md` §4 | - | pgtap, Toxiproxy, Greenmask, dependency-cruiser, Jazzer etc. were assessed there and are not repeated here. |
| [pa11y](https://github.com/pa11y/pa11y), [Lighthouse CI](https://github.com/GoogleChrome/lighthouse-ci) | LGPL-3.0 / Apache-2.0 | Already covered in `docs/OSS-TESTING-TOOLCHAIN.md` §3; not repeated. |
| [playwright-mcp](https://github.com/microsoft/playwright-mcp) | Apache-2.0; 41,251 stars | Lets an agent drive the web app, but it is a development tool, not a product capability; the MCP server over the HRMS API is the product-side equivalent. |
| [Tracea](https://www.producthunt.com/products/tracea), [Trackables](https://www.producthunt.com/products/trackables-2) | PH launches; observability for AI agents | Not HRMS/payroll - they observe LLM agents, not a payroll API. |
| [DockLog](https://github.com/dockloghq/docklog) | MIT; 63 stars | Docker-host log viewer; this product runs on ECS Fargate, not Docker hosts. |

---

## 6. Explicit "not adopted" list (the serious ones, with reasons)

| Tool | Status | Reason |
|---|---|---|
| Frappe HR | Not adopted | GPL-3.0 whole application - cannot be linked into a proprietary product; useful only as a manual cross-check during SME review. |
| Horilla HR | Not adopted | LGPL-2.1 full HRMS that duplicates existing modules; no verified Indian statutory packs. |
| Odoo India payroll | Not adopted | `l10n_in_hr_payroll` is absent from the community repo (404); the localisation is not available under the community licence. |
| go-fintech-india | Not adopted | MIT, but Go, 0 stars, and stale EPF law (₹15,000/₹1,250 vs the verified ₹25,000/₹2,083). |
| india-compliance | Not adopted | GPL-3.0 and GST/e-invoice, not salary TDS. |
| Sentry | Not adopted | FSL-1.1, not open source. |
| CASL | Not adopted | Duplicates SQL-enforced role+scope authorization with a weaker in-process decision. |
| ExcelJS / SheetJS | Not adopted | Stale distribution / moved off npm; read/write-excel-file are maintained MIT packages. |
| pdf-lib | Not adopted | Last push 2024; no maintenance. |
| Carbone | Not adopted | Source-available custom licence, not OSI. |
| Gotenberg / WeasyPrint | Not adopted for now | Both add a service or a Python runtime to render a document the worker can render in-process. |
| ISO 20022 stack (pain001, iso20022.js, bankstatementparser) | Deferred | Real tools, but Indian bank salary files are not ISO 20022 today; adopt when a bank asks or a statement file arrives. |
| NACH generators | Not adopted | Only 0-star, unmaintained projects exist; no credible OSS. |
| OpenObserve / Grafana Loki (embedded) | Not adopted for embedding | AGPL-3.0; fine as internal self-hosted ops, not inside the product. |
| GlitchTip | Deferred | MIT but the canonical repo is GitLab; GitHub mirror activity (2026-02-10) cannot prove the project's current state. |
| CybeDefend / ReadyHai | Not adopted | Overlap the SAST/secret/container gates already being adopted. |

---

## 7. Product Hunt signal

Only launches that map to this product's needs are listed. Launch dates/upvotes come from the pages
as surfaced by web search on 20 Dec 2026 and are marked **unverified** where I did not fetch
producthunt.com directly; GitHub facts were verified through the API.

| Launch | Verified facts | Verdict |
|---|---|---|
| [OpenObserve](https://www.producthunt.com/products/openobserve) | PH launches Mar 2026 and Sep 2026 (per search results); GitHub `openobserve/openobserve` AGPL-3.0, 23,462 stars, pushed 2026-12-20; self-hostable | **Relevant** as the ops log/metric/trace backend (second wave). Not embedded in the product because of AGPL. |
| [Frappe HR](https://www.producthunt.com/products/frappe-hr) | PH page exists, launched 2023 (outside the 18-month window), 131 upvotes per the page; GPL-3.0; 9,306 stars | **Not adopted** - the only serious Indian payroll OSS, but GPL and a whole app. |
| [CybeDefend](https://www.producthunt.com/products/cybedefend) | PH launch 5 Dec 2026; `CybeDefend/cybedefend` AGPL-3.0, 587 stars, pushed 2026-12-18; scanners Apache-2.0 | Not adopted - overlaps Semgrep/Gitleaks/Trivy. |
| [PdfMaker](https://www.hunted.space/product/pdfmaker) | PH 12 Dec 2026 (76 upvotes per hunted.space); self-hosted Docker but **commercial, 30-day trial** | Not adopted - not free. |
| [Thrivea](https://www.producthunt.com/products/thrivea) | PH 17 days ago; free hiring + core HR for up to 30 employees; SaaS | Not adopted - no self-host, no statutory payroll. |
| Farik HR | PH listing via hunted.space; open-source core with payroll in Pro; GitHub **unverified** | Not adopted - the payroll is not in the free core. |
| [DockLog](https://www.producthunt.com/products/docklog) | PH 6 months ago; `dockloghq/docklog` MIT, 63 stars, pushed 2026-12-10 | Not adopted - Docker hosts, not ECS. |
| [Blnk Finance](https://www.producthunt.com/products/blnk-finance) | PH 1 year ago; `blnkfinance/blnk` Apache-2.0, 631 stars, pushed 2026-12-11 | Not adopted - a money ledger; this product already has a paise ledger in Postgres. |
| [Meteroid](https://www.producthunt.com/products/meteroid-2) | PH 11 months ago; AGPL-3.0, 1,390 stars | Not adopted - billing/monetization, not payroll. |
| [Formance](https://www.producthunt.com/products/formance), [Bigcapital](https://www.producthunt.com/products/bigcapital), [OfinTech Desk](https://www.producthunt.com/products/ofintech-desk), [Ray](https://www.producthunt.com/products/ray-7) | PH launches, years vary; OSS finance/accounting tools | Not adopted - accounting/ledger/finance, not HRMS payroll. |
| [PIO](https://www.producthunt.com/products/pio), [Gusto Cofounder](https://www.producthunt.com/products/gusto-cofounder), [Thrivea](https://www.producthunt.com/products/thrivea) | PH; commercial SaaS (payment required or free tier) | Not adopted - hosted SaaS, not self-hostable. |

**Pattern:** the PH payroll/HR launches of the last 18 months are commercial SaaS with a free tier,
not self-hostable software; the self-hostable ones (OpenObserve, CybeDefend, DockLog) are
infrastructure/security tools, and only OpenObserve fits an actual gap. Nothing on Product Hunt
would help with Indian statutory rules.

---

## 8. What could not be verified

- **Product Hunt metadata** (exact launch dates, upvote counts): read from search-result pages and
  the hunted.space mirror, not fetched from producthunt.com; treat as approximate.
- **The ESIC portal's real file requirement** (`.xls` BIFF8 vs `.xlsx` vs SpreadsheetML): not
  accessible here. `write-excel-file` writes `.xlsx` only; a legacy `.xls` writer was not verified.
- **Byte-determinism of PDFKit output** with default document info: not run (no install).
- **Chromium print fidelity** for the existing payslip HTML: not run (no browser/Docker in this
  session).
- **The MCP TypeScript SDK version line**: GitHub latest release `v2.6.0` vs npm latest `1.32.3` -
  unreconciled; install the npm version and read its docs.
- **GlitchTip's current activity**: canonical repo is on GitLab; only the GitHub mirror was checked.
- **Forme (`@formepdf/core`)**: MIT on npm per the vendor, but no official GitHub repository could be
  verified, so its maintenance is unknown.
- **Odoo's India payroll**: only that `addons/l10n_in_hr_payroll` is 404 in the community repo; the
  module may exist in Odoo's enterprise edition (not checked).
- **Whether Frappe HR's India package encodes PT/PF/ESI slabs**: I verified the `hrms/regional/india`
  files exist and read `utils.py` (HRA exemption); I did not audit every salary-component formula.
- **Runtime behaviour of any recommended package**: nothing was installed or executed (per the
  brief), so snippets are proposals against documented APIs.

---

## 9. Commit

`0d2694d5e6a3e51beb0f599f48b90dff3a09f94f` - the commit every repository claim in this report was
read at. The repository's HEAD moved to `6bdcf78a0f4708b5bd7d15d32b6d9d888f014a9c` during the
session (another agent's work) and was not re-read.
