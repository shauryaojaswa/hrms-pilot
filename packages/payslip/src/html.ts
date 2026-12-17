/**
 * Self-contained, print-ready A4 payslip HTML.
 *
 * Everything is inlined: one <style> block, system fonts only, no scripts and
 * no remote assets. Every piece of user-supplied text goes through escapeHtml()
 * because this document is emailed and downloaded as an attachment.
 */
import { formatINR, paise } from '@hrms/money';
import type { PayslipLine, PayslipModel } from './model.js';
import { formatIndianWords } from './text.js';

const inr = (value: bigint): string => formatINR(paise(value));

export function escapeHtml(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function compareText(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

function renderLineTable(lines: readonly PayslipLine[]): string {
  const rows = lines.length
    ? lines
        .map(
          (line) =>
            `<tr><td class="code">${escapeHtml(line.code)}</td><td>${escapeHtml(line.label)}</td><td class="amount">${inr(line.amountPaise)}</td></tr>`,
        )
        .join('\n')
    : '<tr><td colspan="3" class="muted">No items</td></tr>';

  return `<table>
        <thead><tr><th>Code</th><th>Component</th><th class="amount">Amount</th></tr></thead>
        <tbody>
${rows}
        </tbody>
      </table>`;
}

const STATUTORY_LABELS: ReadonlyArray<[keyof PayslipModel['statutory'], string]> = [
  ['pfEmployeePaise', 'PF (Employee)'],
  ['pfEmployerPaise', 'PF (Employer)'],
  ['esiEmployeePaise', 'ESI (Employee)'],
  ['esiEmployerPaise', 'ESI (Employer)'],
  ['ptPaise', 'Professional Tax'],
  ['lwfEmployeePaise', 'LWF (Employee)'],
  ['lwfEmployerPaise', 'LWF (Employer)'],
];

const STYLES = `@page { size: A4; margin: 12mm; }
* { box-sizing: border-box; }
html { -webkit-print-color-adjust: exact; print-color-adjust: exact; }
body { margin: 0; background: #fff; color: #111827; font-family: Arial, Helvetica, sans-serif; font-size: 12px; line-height: 1.45; }
.payslip { max-width: 186mm; margin: 0 auto; padding: 4mm 0; }
.header { display: flex; justify-content: space-between; align-items: flex-start; gap: 16px; border-bottom: 2px solid #111827; padding-bottom: 8px; }
.company h1 { margin: 0 0 2px; font-size: 18px; letter-spacing: .2px; }
.company p { margin: 0; color: #374151; }
.ids { margin-top: 4px; display: flex; flex-wrap: wrap; gap: 4px 12px; color: #374151; font-size: 11px; }
.period { text-align: right; }
.period h2 { margin: 0; font-size: 16px; text-transform: uppercase; letter-spacing: 1px; }
.period p { margin: 0; }
.period-label { font-weight: bold; }
.period-range { color: #374151; font-size: 11px; }
.employee { margin-top: 10px; }
.employee dl, .attendance dl { display: grid; grid-template-columns: repeat(3, 1fr); gap: 4px 16px; margin: 0; }
.field { display: flex; flex-direction: column; }
.field dt { color: #6b7280; font-size: 10px; text-transform: uppercase; letter-spacing: .4px; }
.field dd { margin: 0; font-weight: 600; }
.columns { display: grid; grid-template-columns: 1fr 1fr; gap: 12px; margin-top: 12px; }
.panel { border: 1px solid #d1d5db; border-radius: 4px; padding: 8px; }
.panel h3 { margin: 0 0 6px; font-size: 12px; text-transform: uppercase; letter-spacing: .6px; }
table { width: 100%; border-collapse: collapse; }
th, td { padding: 3px 4px; border-bottom: 1px solid #e5e7eb; text-align: left; vertical-align: top; }
th { color: #6b7280; font-size: 10px; text-transform: uppercase; letter-spacing: .4px; }
tbody tr:last-child td { border-bottom: none; }
td.code { color: #6b7280; white-space: nowrap; }
td.amount, th.amount { text-align: right; white-space: nowrap; font-variant-numeric: tabular-nums; }
.muted { color: #9ca3af; font-style: italic; }
.totals { margin-top: 12px; border: 1px solid #111827; border-radius: 4px; padding: 8px 10px; }
.total-row { display: flex; justify-content: space-between; padding: 2px 0; }
.total-row.net { border-top: 2px solid #111827; margin-top: 4px; padding-top: 6px; font-size: 14px; font-weight: bold; }
.words { margin: 6px 0 0; font-size: 11px; color: #374151; }
.attendance { margin-top: 12px; }
.warnings { margin-top: 12px; border: 1px solid #f59e0b; background: #fffbeb; border-radius: 4px; padding: 8px 10px; }
.warnings h3 { margin: 0 0 4px; font-size: 12px; text-transform: uppercase; letter-spacing: .6px; color: #92400e; }
.warnings ul { margin: 0; padding-left: 18px; }
footer { margin-top: 14px; border-top: 1px solid #d1d5db; padding-top: 6px; color: #6b7280; font-size: 10px; display: flex; flex-wrap: wrap; gap: 4px 8px; }
.version { white-space: nowrap; }
@media print { .payslip { padding: 0; } body { font-size: 11px; } }`;

export function renderPayslipHtml(model: PayslipModel): string {
  const address = (model.company.addressLines ?? [])
    .map((line) => `<p>${escapeHtml(line)}</p>`)
    .join('\n      ');

  const companyIdEntries: Array<[string, string | undefined]> = [
    ['GSTIN', model.company.gstin],
    ['PAN', model.company.pan],
    ['PF Code', model.company.pfCode],
    ['ESI Code', model.company.esiCode],
  ];
  const companyIds = companyIdEntries
    .flatMap(([label, value]) =>
      value ? [`<span><strong>${escapeHtml(label)}</strong> ${escapeHtml(value)}</span>`] : [],
    )
    .join('');

  const employeeEntries: Array<[string, string | undefined]> = [
    ['Employee Code', model.employee.employeeCode],
    ['Name', model.employee.fullName],
    ['Designation', model.employee.designation],
    ['Department', model.employee.department],
    ['Location', model.employee.location],
    ['Date of Joining', model.employee.dateOfJoining],
    ['Bank A/C', model.employee.bankAccountLast4 ? `XXXX${model.employee.bankAccountLast4}` : undefined],
  ];
  const employeeFields = employeeEntries
    .flatMap(([label, value]) =>
      value
        ? [`<div class="field"><dt>${escapeHtml(label)}</dt><dd>${escapeHtml(value)}</dd></div>`]
        : [],
    )
    .join('');

  const statutoryFields = STATUTORY_LABELS.flatMap(([key, label]) => {
    const value = model.statutory[key];
    return value === undefined
      ? []
      : [`<div class="field"><dt>${escapeHtml(label)}</dt><dd>${inr(value)}</dd></div>`];
  }).join('');

  const versionEntries = Object.entries(model.rulePackVersions).sort(([a], [b]) =>
    compareText(a, b),
  );
  const versions = versionEntries.length
    ? versionEntries
        .map(([code, version]) => `<span class="version">${escapeHtml(code)} ${escapeHtml(version)}</span>`)
        .join('\n    ')
    : '<span class="version">none</span>';

  const warnings = model.warnings.length
    ? `<section class="warnings">
    <h3>Warnings</h3>
    <ul>
      ${model.warnings.map((warning) => `<li>${escapeHtml(warning)}</li>`).join('\n      ')}
    </ul>
  </section>`
    : '';

  const informational = model.informational.length
    ? `<section class="panel info">
    <h3>Information</h3>
    ${renderLineTable(model.informational)}
  </section>`
    : '';

  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>${escapeHtml(model.company.name)} payslip ${escapeHtml(model.period.label)}</title>
  <style>
${STYLES}
  </style>
</head>
<body>
<main class="payslip">
  <header class="header">
    <div class="company">
      <h1>${escapeHtml(model.company.name)}</h1>
      ${address}
      ${companyIds ? `<div class="ids">${companyIds}</div>` : ''}
    </div>
    <div class="period" data-testid="period">
      <h2>Payslip</h2>
      <p class="period-label">${escapeHtml(model.period.label)}</p>
      <p class="period-range">${escapeHtml(model.period.periodStart)} to ${escapeHtml(model.period.periodEnd)}</p>
    </div>
  </header>

  <section class="employee" data-testid="employee">
    <dl>
      ${employeeFields}
    </dl>
  </section>

  <div class="columns">
    <section class="panel">
      <h3>Earnings</h3>
      ${renderLineTable(model.earnings)}
    </section>
    <section class="panel">
      <h3>Deductions</h3>
      ${renderLineTable(model.deductions)}
    </section>
  </div>

  <div class="columns">
    <section class="panel">
      <h3>Employer Contributions</h3>
      ${renderLineTable(model.employerContributions)}
    </section>
    <section class="panel">
      <h3>Statutory Summary</h3>
      ${statutoryFields ? `<dl class="statutory">${statutoryFields}</dl>` : '<p class="muted">No statutory components.</p>'}
    </section>
  </div>

  ${informational}

  <section class="totals">
    <div class="total-row"><span>Gross Earnings</span><span class="amount" data-testid="gross">${inr(model.totals.grossPaise)}</span></div>
    <div class="total-row"><span>Total Deductions</span><span class="amount" data-testid="deductions">${inr(model.totals.totalDeductionsPaise)}</span></div>
    <div class="total-row net"><span>Net Payable</span><span class="amount" data-testid="net">${inr(model.totals.netPaise)}</span></div>
    <p class="words">Net Payable in words: <strong>${escapeHtml(formatIndianWords(model.totals.netPaise))}</strong></p>
  </section>

  <section class="attendance panel">
    <h3>Attendance</h3>
    <dl>
      <div class="field"><dt>Payable Days</dt><dd>${escapeHtml(model.attendance.payableDays)}</dd></div>
      <div class="field"><dt>LOP Days</dt><dd>${escapeHtml(model.attendance.lopDays)}</dd></div>
      <div class="field"><dt>Factor</dt><dd>${escapeHtml(model.attendance.factor)}</dd></div>
    </dl>
  </section>

  ${warnings}

  <footer>
    <span>Rule pack versions:</span>
    ${versions}
  </footer>
</main>
</body>
</html>
`;
}
