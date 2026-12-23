/**
 * THE TAX CERTIFICATE MODEL - Form 16 (Part A + Part B), and Form 130 under
 * the Income-tax Act 2025.
 *
 * `@hrms/form16` is a sibling of `@hrms/payslip` and `@hrms/letters`: one
 * document type per package. The model is the certificate's CONTENT; the HTML
 * renderer is in this file and the deterministic PDF renderer is in `pdf.ts`.
 * Neither renderer computes a rupee or invents a section - every amount and
 * every word about the signature comes from the model.
 *
 * WHICH FORM THIS IS
 *
 * The Income-tax Act 2025 replaced Form 16 with Form 130 from the financial
 * year 2026-27, and the TDS on salary moved to section 392(1) of that Act at
 * the same boundary. The rule that decides it lives in ONE place -
 * `apps/api/src/exports/tds-form.ts` - and this file does not re-derive it:
 * the certificate takes the same `tdsFormForFinancialYear()` answer the TDS
 * statement takes, and reads the number off it. A screen and a file that
 * named different forms would be indefensible.
 *
 * WHAT THE DOCUMENT IS
 *
 * A RECORD, not a rendering: the employer's certificate for one employee and
 * one financial year, built from the TDS ledger. The HTML is a rendering of
 * that content, and the content is what the digest covers.
 *
 * IT IS LABELLED UNVERIFIED
 *
 * The layout of a statutory certificate has never been validated against the
 * Income Tax Department portal, and no FVU validation has been run over this
 * statutory family. The document says so at the top, in the footer and in the
 * API answer - not as a footnote nobody reads, but as the first thing on the
 * page.
 *
 * THE SIGNATURE IS A PLACEHOLDER
 *
 * See `form16-signature.ts`: a recorded signer and a tamper-evident digest,
 * and a printed block that says in words that it is not a signature.
 */
import { formatINR, paise } from '@hrms/money';
import { escapeHtml } from '@hrms/payslip';

/** The employer on the certificate. */
export interface Form16Employer {
  name: string;
  entityName: string | null;
  addressLines: string[];
  pan: string | null;
  /** The employer's TAN (column added by 0070). Null when the tenant has not recorded it. */
  tan: string | null;
  gstin: string | null;
}

/** The employee the certificate is for. */
export interface Form16Employee {
  employeeCode: string;
  fullName: string;
  pan: string | null;
  addressLines: string[];
  dateOfJoining: string | null;
  designation: string | null;
}

/** One declared figure. */
export interface Form16Claim {
  label: string;
  /** Integer paise, as a decimal string. Never a float. */
  paise: string;
}

/** One quarter of the financial year. */
export interface Form16Quarter {
  /** 'Q1 (Apr - Jun)'. */
  label: string;
  salaryPaise: string;
  /** The taxable income the payroll projected, when the run recorded one. */
  taxablePaise: string | null;
  tdsPaise: string;
}

/** Where the figures came from - and the honest answer when they differ. */
export interface Form16LedgerSource {
  /**
   * `TDS_LEDGER`       the rows of `tds_ledger` for this financial year.
   * `PAYROLL_RUN_LINES` the TDS deduction lines of the payroll runs, for the
   *                    periods the ledger does not cover.
   */
  source: 'TDS_LEDGER' | 'PAYROLL_RUN_LINES';
  /** How many periods the certificate covers. */
  periods: number;
  /** The sentence that says where every figure came from. */
  note: string;
}

/** The signature block: who recorded it, and what it is not. */
export interface Form16Signature {
  status: 'NOT_SIGNED';
  providerId: string;
  label: string;
  disclaimer: string;
  signerName: string | null;
  signerRole: string | null;
  signedAt: string | null;
  /** The tamper-evident digest of the content, when the certificate was issued. */
  digest: string | null;
}

/** The whole certificate. */
export interface Form16Model {
  /** '16' or '130'. */
  formNumber: string;
  /** 'Form 16' or 'Form 130'. */
  formLabel: string;
  /** The Act the section lives in. */
  statute: string;
  /** The section the salary TDS is deducted under. */
  section: string;
  financialYear: string;
  periodFrom: string;
  periodTo: string;
  /** The day the certificate was produced. */
  generatedOn: string;
  employer: Form16Employer;
  employee: Form16Employee;
  declaration: {
    /** False when the employee has declared nothing for this financial year. */
    present: boolean;
    regime: string | null;
    regimeLabel: string;
    declaredOn: string | null;
    validFrom: string | null;
    childrenCount: number;
    hraMonthlyRentPaise: string | null;
    hraCity: string | null;
    claims: Form16Claim[];
    previousEmployerIncomePaise: string;
    previousEmployerTdsPaise: string;
    employerNpsPaise: string;
  };
  quarters: Form16Quarter[];
  totals: { salaryPaise: string; tdsPaise: string };
  /** The taxable income for the year, when the payroll recorded one. */
  taxableIncomePaise: string | null;
  ledger: Form16LedgerSource;
  signature: Form16Signature;
  verification: { status: 'UNVERIFIED'; note: string };
}

const inr = (value: string | null | undefined): string => {
  if (value === null || value === undefined || !/^-?\d+$/.test(String(value).trim())) return '-';
  return formatINR(paise(String(value).trim()));
};

/**
 * A file name that is safe in a `Content-Disposition` header.
 *
 * A quote would end the quoted name, and a CR or an LF would split the
 * header. Neither may reach the wire.
 */
export function safeFileName(name: string): string {
  return String(name ?? '')
    .replace(/[\r\n"\\]/g, '')
    .trim() || 'download';
}

/**
 * The file name the certificate is downloaded under.
 *
 * The employee code is a person's code, not a file-system token: it may hold a
 * space or a slash, and both would break the download. It is reduced to
 * characters that are safe in a name, and the form and the year are kept so
 * a file kept in a folder is still identifiable a year later. The extension
 * names the rendering: HTML by default (existing links), PDF on request.
 */
export type Form16FileFormat = 'html' | 'pdf';

export function form16FileName(model: Form16Model, format: Form16FileFormat = 'html'): string {
  const code = model.employee.employeeCode.replace(/[^A-Za-z0-9._-]+/g, '-').replace(/^-+|-+$/g, '');
  return `form-${model.formNumber}_${model.financialYear}_${code || 'employee'}.${format}`;
}

const STYLES = `@page { size: A4; margin: 12mm; }
* { box-sizing: border-box; }
html { -webkit-print-color-adjust: exact; print-color-adjust: exact; }
body { margin: 0; background: #fff; color: #111827; font-family: Arial, Helvetica, sans-serif; font-size: 12px; line-height: 1.45; }
.certificate { max-width: 186mm; margin: 0 auto; padding: 4mm 0; }
.unverified { border: 2px solid #b54708; background: #fffaeb; color: #b54708; border-radius: 4px; padding: 8px 10px; margin-bottom: 10px; font-weight: 600; }
.unverified p { margin: 2px 0 0; font-weight: 400; }
.header { display: flex; justify-content: space-between; align-items: flex-start; gap: 16px; border-bottom: 2px solid #111827; padding-bottom: 8px; }
.header h1 { margin: 0 0 2px; font-size: 18px; letter-spacing: .2px; }
.header p { margin: 0; color: #374151; }
.period { text-align: right; }
.period h2 { margin: 0; font-size: 15px; text-transform: uppercase; letter-spacing: 1px; }
.period p { margin: 0; color: #374151; font-size: 11px; }
.part { margin-top: 12px; border: 1px solid #d1d5db; border-radius: 4px; padding: 9px 10px; }
.part > h2 { margin: 0 0 2px; font-size: 13px; text-transform: uppercase; letter-spacing: .6px; }
.part > .part-sub { margin: 0 0 8px; color: #6b7280; font-size: 11px; }
dl { display: grid; grid-template-columns: repeat(3, 1fr); gap: 5px 16px; margin: 0; }
.field { display: flex; flex-direction: column; }
.field dt { color: #6b7280; font-size: 10px; text-transform: uppercase; letter-spacing: .4px; }
.field dd { margin: 0; font-weight: 600; }
table { width: 100%; border-collapse: collapse; margin-top: 8px; }
th, td { padding: 3px 4px; border-bottom: 1px solid #e5e7eb; text-align: left; vertical-align: top; }
th { color: #6b7280; font-size: 10px; text-transform: uppercase; letter-spacing: .4px; }
td.amount, th.amount { text-align: right; white-space: nowrap; font-variant-numeric: tabular-nums; }
tfoot td { font-weight: 700; border-top: 2px solid #111827; border-bottom: none; }
.muted { color: #6b7280; }
.note { margin: 6px 0 0; color: #374151; font-size: 11px; }
.signature { margin-top: 10px; border: 1px dashed #374151; border-radius: 4px; padding: 8px 10px; }
.signature h3 { margin: 0 0 4px; font-size: 11px; text-transform: uppercase; letter-spacing: .6px; }
.signature .placeholder { display: inline-block; border-bottom: 1px solid #374151; min-width: 220px; color: #6b7280; font-style: italic; }
.signature p { margin: 4px 0 0; font-size: 11px; }
footer { margin-top: 12px; border-top: 1px solid #d1d5db; padding-top: 6px; color: #6b7280; font-size: 10px; display: flex; flex-wrap: wrap; gap: 4px 8px; }
.digest { word-break: break-all; }
@media print { .certificate { padding: 0; } body { font-size: 11px; } }`;

function renderFields(entries: Array<[string, string | null | undefined]>): string {
  return entries
    .map(
      ([label, value]) =>
        `<div class="field"><dt>${escapeHtml(label)}</dt><dd>${
          value === null || value === undefined || value === '' ? '-' : escapeHtml(value)
        }</dd></div>`,
    )
    .join('\n');
}

function renderClaims(claims: readonly Form16Claim[]): string {
  if (claims.length === 0) {
    return '<p class="muted">No exemption or deduction was declared.</p>';
  }
  const rows = claims
    .map(
      (claim) =>
        `<tr><td>${escapeHtml(claim.label)}</td><td class="amount">${inr(claim.paise)}</td></tr>`,
    )
    .join('\n');
  return `<table>
        <thead><tr><th>Declared</th><th class="amount">Amount</th></tr></thead>
        <tbody>
${rows}
        </tbody>
      </table>`;
}

function renderQuarters(model: Form16Model): string {
  const rows = model.quarters
    .map(
      (quarter) =>
        `<tr><td>${escapeHtml(quarter.label)}</td>` +
        `<td class="amount">${inr(quarter.salaryPaise)}</td>` +
        `<td class="amount">${quarter.taxablePaise === null ? '-' : inr(quarter.taxablePaise)}</td>` +
        `<td class="amount">${inr(quarter.tdsPaise)}</td></tr>`,
    )
    .join('\n');
  const totalTaxable =
    model.taxableIncomePaise === null ? '-' : inr(model.taxableIncomePaise);
  return `<table>
        <thead><tr>
          <th>Quarter</th>
          <th class="amount">Salary paid</th>
          <th class="amount">Taxable income</th>
          <th class="amount">TDS deducted</th>
        </tr></thead>
        <tbody>
${rows}
        </tbody>
        <tfoot><tr>
          <td>Total</td>
          <td class="amount">${inr(model.totals.salaryPaise)}</td>
          <td class="amount">${totalTaxable}</td>
          <td class="amount">${inr(model.totals.tdsPaise)}</td>
        </tr></tfoot>
      </table>`;
}

/**
 * The certificate as a self-contained, print-ready A4 document.
 *
 * Everything is inlined: one <style> block, system fonts, no scripts and no
 * remote assets. Every piece of text that came from a person goes through
 * escapeHtml(), because this document is downloaded as an attachment.
 */
export function renderForm16Html(model: Form16Model): string {
  const employerAddress = model.employer.addressLines
    .map((line) => `<p>${escapeHtml(line)}</p>`)
    .join('\n        ');
  const employeeAddress = model.employee.addressLines
    .map((line) => `<p>${escapeHtml(line)}</p>`)
    .join('\n        ');

  const declarationBody = model.declaration.present
    ? `${renderFields([
        ['Tax regime', model.declaration.regimeLabel],
        ['Declared on', model.declaration.declaredOn],
        ['Effective from', model.declaration.validFrom],
        ['Children', String(model.declaration.childrenCount)],
        [
          'House rent paid',
          model.declaration.hraMonthlyRentPaise === null
            ? null
            : `${inr(model.declaration.hraMonthlyRentPaise)} a month${
                model.declaration.hraCity ? ` (${model.declaration.hraCity})` : ''
              }`,
        ],
        ['Previous employer income', inr(model.declaration.previousEmployerIncomePaise)],
        ['Previous employer TDS', inr(model.declaration.previousEmployerTdsPaise)],
        ['Employer NPS contribution', inr(model.declaration.employerNpsPaise)],
      ])}
      ${renderClaims(model.declaration.claims)}`
    : `<p class="note">The employee has not submitted a declaration for this financial year. ` +
      `This certificate therefore states the employer's figures only, and the employee's own ` +
      `declaration is not on file.</p>`;

  const signerName = model.signature.signerName ?? 'Not recorded - the certificate has not been issued';
  const signedAt = model.signature.signedAt
    ? model.signature.signedAt.slice(0, 10)
    : 'Not issued';

  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${escapeHtml(model.formLabel)} ${escapeHtml(model.financialYear)} - ${escapeHtml(
    model.employee.fullName,
  )}</title>
<style>
${STYLES}
</style>
</head>
<body>
<div class="certificate">
  <div class="unverified">
    ${escapeHtml(model.verification.status)} - not a validated statutory document.
    <p>${escapeHtml(model.verification.note)}</p>
  </div>

  <div class="header">
    <div>
      <h1>${escapeHtml(model.formLabel)}</h1>
      <p>Certificate of tax deducted at source on salary</p>
      <p>${escapeHtml(model.employer.name)}${
        model.employer.entityName ? ` - ${escapeHtml(model.employer.entityName)}` : ''
      }</p>
    </div>
    <div class="period">
      <h2>${escapeHtml(model.financialYear)}</h2>
      <p>${escapeHtml(model.periodFrom)} to ${escapeHtml(model.periodTo)}</p>
      <p>Section ${escapeHtml(model.section)}, ${escapeHtml(model.statute)}</p>
    </div>
  </div>

  <section class="part">
    <h2>Part A - Employee's declaration</h2>
    <p class="part-sub">What the employee declared for this financial year.</p>
    <dl>
${renderFields([
  ['Employee code', model.employee.employeeCode],
  ['Name', model.employee.fullName],
  ['PAN', model.employee.pan],
  ['Designation', model.employee.designation],
  ['Date of joining', model.employee.dateOfJoining],
  ['Address', null],
])}
    </dl>
    ${employeeAddress ? `<div class="field"><dt>Address</dt><dd>${
      employeeAddress
    }</dd></div>` : ''}
    ${declarationBody}
  </section>

  <section class="part">
    <h2>Part B - Employer's certificate</h2>
    <p class="part-sub">What the employer deducted at source, and where it came from.</p>
    <dl>
${renderFields([
  ['Employer', model.employer.name],
  ['PAN', model.employer.pan],
  ['TAN', model.employer.tan],
  ['GSTIN', model.employer.gstin],
  ['Address', null],
])}
    </dl>
    ${employerAddress ? `<div class="field"><dt>Address</dt><dd>${
      employerAddress
    }</dd></div>` : ''}
    ${renderQuarters(model)}
    <p class="note">${escapeHtml(model.ledger.note)}</p>

    <div class="signature">
      <h3>${escapeHtml(model.signature.label)}</h3>
      <p>Prepared by: <strong>${escapeHtml(signerName)}</strong>${
        model.signature.signerRole ? ` (${escapeHtml(model.signature.signerRole)})` : ''
      }</p>
      <p>Date: ${escapeHtml(signedAt)}</p>
      <p class="placeholder">[ signature placeholder - no signature applied ]</p>
      <p>${escapeHtml(model.signature.disclaimer)}</p>
    </div>
  </section>

  <footer>
    <span>${escapeHtml(model.formLabel)} - ${escapeHtml(model.financialYear)} - ${escapeHtml(
      model.employee.employeeCode,
    )}</span>
    <span>Generated ${escapeHtml(model.generatedOn)}</span>
    <span>${escapeHtml(model.verification.status)}</span>
    ${
      model.signature.digest
        ? `<span class="digest">Tamper-evident digest: ${escapeHtml(model.signature.digest)}</span>`
        : ''
    }
  </footer>
</div>
</body>
</html>
`;
}
