/**
 * Statutory export builders.
 *
 * Each builder is a PURE function of an `ExportRun` (fabricated in tests, loaded
 * from payroll_statements / payroll_lines / employees in the service) and
 * returns `{ filename, contentType, content }` for the frontend to download.
 *
 * Rules shared by every file:
 *   • MONEY IS IN WHOLE RUPEES, EXCEPT the TDS statement, which carries the
 *     2 decimals of the statutory form. The system stores paise; the
 *     conversion is integer arithmetic on bigint only (export-money.ts). No
 *     floats.
 *   • Rows are ordered by employee code, so the same run always produces the
 *     byte-identical file.
 *   • The filename carries the pay period (YYYY-MM of the period start).
 *   • A file that names a statutory form is named by the TAX YEAR of the run
 *     (tds-form.ts): Form 24Q for FY 2025-26 and earlier, Form 138 from
 *     FY 2026-27.
 */
import writeXlsxFile from 'write-excel-file/node';
import { rupees, rupeesWithPaise } from './export-money.js';
import { tdsFormForPeriod } from './tds-form.js';
import type { ExportEmployee, ExportFile, ExportRun, ExportWorkbook } from './exports.types.js';

/** The content type of a real workbook. */
export const XLSX_CONTENT_TYPE =
  'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet';

function sorted(employees: readonly ExportEmployee[]): ExportEmployee[] {
  return [...employees].sort((a, b) =>
    a.employeeCode < b.employeeCode ? -1 : a.employeeCode > b.employeeCode ? 1 : 0,
  );
}

/** Sum every line with this component code (there is normally exactly one). */
function amount(employee: ExportEmployee, code: string): bigint {
  let total = 0n;
  for (const line of employee.lines) {
    if (line.code === code) total += BigInt(line.amountPaise);
  }
  return total;
}

function hasLine(employee: ExportEmployee, ...codes: string[]): boolean {
  return employee.lines.some((line) => codes.includes(line.code));
}

function periodLabel(run: ExportRun): string {
  return run.period.periodStart.slice(0, 7);
}

function min(a: bigint, b: bigint): bigint {
  return a < b ? a : b;
}

/** Minimal RFC 4180 quoting: only when a field contains a comma, quote or newline. */
function csvField(value: string): string {
  return /[",\r\n]/.test(value) ? `"${value.replace(/"/g, '""')}"` : value;
}

function csvRow(fields: readonly string[]): string {
  return fields.map(csvField).join(',');
}

function textFile(filename: string, lines: readonly string[]): ExportFile {
  return { filename, contentType: 'text/plain; charset=utf-8', content: `${lines.join('\n')}\n` };
}

function csvFile(filename: string, lines: readonly string[]): ExportFile {
  return { filename, contentType: 'text/csv; charset=utf-8', content: `${lines.join('\n')}\n` };
}

// ───────────────────────────── EPFO ECR ─────────────────────────────

export const ECR_DELIMITER = '#~#';

/**
 * EPFO ECR text file.
 *
 * Official format (EPFO "ECR File Format (For Employers)" help file):
 *   - eleven fields per member, separated by `#~#`;
 *   - NO header row and NO total/trailer row — the portal reads every line as
 *     a member, so an extra line is a rejected upload;
 *   - EVERY MONEY FIELD IS WHOLE RUPEES, not paise; the conversion is HALF-UP
 *     (see export-money.ts);
 *   - the fields, in order: UAN, member name, gross wages, EPF wages, EPS
 *     wages, EDLI wages, employee PF contribution (plus VPF — the layout has no
 *     separate VPF column), employer EPS contribution, employer PF contribution
 *     (the EPF−EPS difference), NCP days, refund of advances.
 *
 * There is no advance ledger in a payroll run yet, so REFUND OF ADVANCES is 0.
 */
export function buildEcrExport(run: ExportRun): ExportFile {
  const members = sorted(run.employees).filter(
    (employee) => employee.pf !== null || hasLine(employee, 'PF_EMPLOYEE'),
  );

  const lines = members.map((employee) => {
    const grossPaise = BigInt(employee.grossPaise);
    const rawWagesPaise = employee.pf === null ? grossPaise : BigInt(employee.pf.wagesPaise);
    const ceilingPaise = employee.pf === null ? rawWagesPaise : BigInt(employee.pf.ceilingPaise);
    const epfWagesPaise =
      employee.pf === null ? rawWagesPaise : BigInt(employee.pf.contributionWagePaise);

    const epsContributionPaise = amount(employee, 'PF_EMPLOYER_EPS');
    const edliContributionPaise = amount(employee, 'EDLI');
    // EPS/EDLI wages are the uncapped wage capped at the PF ceiling. The 2026
    // pack uses the same ₹25,000 ceiling for PF, EPS and EDLI; a pack with a
    // lower EPS/EDLI ceiling would need that ceiling in the trace to be exact.
    const epsWagesPaise = epsContributionPaise > 0n ? min(rawWagesPaise, ceilingPaise) : 0n;
    const edliWagesPaise = edliContributionPaise > 0n ? min(rawWagesPaise, ceilingPaise) : 0n;

    const epfContributionPaise = amount(employee, 'PF_EMPLOYEE') + amount(employee, 'VPF');
    const epsPaise = epsContributionPaise;
    const epfEpsDiffPaise = amount(employee, 'PF_EMPLOYER_EPF');
    const refundPaise = 0n;

    return [
      employee.uan ?? '',
      employee.fullName,
      rupees(grossPaise),
      rupees(epfWagesPaise),
      rupees(epsWagesPaise),
      rupees(edliWagesPaise),
      rupees(epfContributionPaise),
      rupees(epsPaise),
      rupees(epfEpsDiffPaise),
      String(employee.ncpDays),
      rupees(refundPaise),
    ].join(ECR_DELIMITER);
  });

  // No header row and no total row: the portal reads every line as a member.
  return textFile(`ecr_${periodLabel(run)}.txt`, lines);
}

// ───────────────────────────── ESIC ─────────────────────────────

export const ESI_HEADER =
  'IP Number,IP Name,No of Days,Monthly Wages,ESI Employee Contribution,ESI Employer Contribution';

/** One ESI member, with the amounts in whole rupees as NUMBERS. */
export interface EsiMember {
  ipNumber: string;
  ipName: string;
  days: number;
  wages: number;
  employeeContribution: number;
  employerContribution: number;
}

/**
 * The ESI members of a run, and the totals.
 *
 * Both files - the CSV and the workbook - are built from THESE rows, so the
 * two never disagree: the same employees, the same days, the same amounts.
 */
export function esiMembers(run: ExportRun): { members: EsiMember[]; totals: EsiMember } {
  const rows = sorted(run.employees).filter((employee) =>
    hasLine(employee, 'ESI_EMPLOYEE', 'ESI_EMPLOYER'),
  );
  let totDays = 0;
  let totWages = 0n;
  let totEmployee = 0n;
  let totEmployer = 0n;

  const members: EsiMember[] = rows.map((employee) => {
    const wagesPaise =
      employee.esiWagesPaise === null ? BigInt(employee.grossPaise) : BigInt(employee.esiWagesPaise);
    const employeePaise = amount(employee, 'ESI_EMPLOYEE');
    const employerPaise = amount(employee, 'ESI_EMPLOYER');
    totDays += employee.paidDays;
    totWages += wagesPaise;
    totEmployee += employeePaise;
    totEmployer += employerPaise;
    return {
      ipNumber: employee.esicIpNumber ?? '',
      ipName: employee.fullName,
      days: employee.paidDays,
      wages: Number(rupees(wagesPaise)),
      employeeContribution: Number(rupees(employeePaise)),
      employerContribution: Number(rupees(employerPaise)),
    };
  });

  return {
    members,
    totals: {
      ipNumber: 'TOTAL',
      ipName: '',
      days: totDays,
      wages: Number(rupees(totWages)),
      employeeContribution: Number(rupees(totEmployee)),
      employerContribution: Number(rupees(totEmployer)),
    },
  };
}

/**
 * ESIC monthly contribution file. Every amount is in WHOLE RUPEES.
 * Monthly wages come from the ESI segment trace (the pack's wage base), or the
 * statement gross when the trace is unavailable. Shares are what the engine
 * already rounded UP to the rupee.
 */
export function buildEsiExport(run: ExportRun): ExportFile {
  const { members, totals } = esiMembers(run);
  const lines = members.map((member) =>
    csvRow([
      member.ipNumber,
      member.ipName,
      String(member.days),
      String(member.wages),
      String(member.employeeContribution),
      String(member.employerContribution),
    ]),
  );
  const footer = csvRow([
    totals.ipNumber,
    totals.ipName,
    String(totals.days),
    String(totals.wages),
    String(totals.employeeContribution),
    String(totals.employerContribution),
  ]);
  return csvFile(`esi_${periodLabel(run)}.csv`, [ESI_HEADER, ...lines, footer]);
}

/**
 * The same ESIC file as a real spreadsheet.
 *
 * The ESI file the portal is said to want is a spreadsheet with six columns,
 * so the workbook carries them as COLUMNS - with the money in numeric cells,
 * which is what a portal reads - and the same rows as the CSV.
 *
 * The layout is still marked UNVERIFIED: nobody has run this file against the
 * portal, and the export says so in every response.
 */
export async function buildEsiSpreadsheet(run: ExportRun): Promise<ExportWorkbook> {
  const { members, totals } = esiMembers(run);
  const rows: Array<Array<string | number>> = [
    [
      'IP Number',
      'IP Name',
      'No of Days',
      'Monthly Wages',
      'ESI Employee Contribution',
      'ESI Employer Contribution',
    ],
    ...members.map((member) => [
      member.ipNumber,
      member.ipName,
      member.days,
      member.wages,
      member.employeeContribution,
      member.employerContribution,
    ]),
    [
      totals.ipNumber,
      totals.ipName,
      totals.days,
      totals.wages,
      totals.employeeContribution,
      totals.employerContribution,
    ],
  ];
  const content = await writeXlsxFile(rows, { sheet: 'ESI' }).toBuffer();
  return {
    filename: `esi_${periodLabel(run)}.xlsx`,
    contentType: XLSX_CONTENT_TYPE,
    content,
  };
}

// ───────────────────────── Professional tax ─────────────────────────

export const PT_HEADER = 'State,Employee Code,Employee Name,Gross Wages,PT Deducted';

/** Professional-tax return: one row per employee with PT actually deducted, in WHOLE RUPEES. */
export function buildPtExport(run: ExportRun): ExportFile {
  const rows = sorted(run.employees).filter((employee) => amount(employee, 'PT') > 0n);
  let totGross = 0n;
  let totPt = 0n;

  const lines = rows.map((employee) => {
    const grossPaise = BigInt(employee.grossPaise);
    const ptPaise = amount(employee, 'PT');
    totGross += grossPaise;
    totPt += ptPaise;
    return csvRow([
      employee.stateCode,
      employee.employeeCode,
      employee.fullName,
      rupees(grossPaise),
      rupees(ptPaise),
    ]);
  });

  const footer = csvRow(['TOTAL', '', '', rupees(totGross), rupees(totPt)]);
  return csvFile(`pt_${periodLabel(run)}.csv`, [PT_HEADER, ...lines, footer]);
}

// ───────────────────────── Labour Welfare Fund ─────────────────────────

export const LWF_HEADER = 'State,Employee Code,Employee Name,Employee Share,Employer Share';

/**
 * Labour-welfare return with establishment totals, in WHOLE RUPEES.
 * Establishment-level employer minimums (CG ₹1,500, MP ₹2,500) are settled by
 * the payroll run, not here; this file reports the collected shares.
 */
export function buildLwfExport(run: ExportRun): ExportFile {
  const rows = sorted(run.employees).filter((employee) =>
    hasLine(employee, 'LWF_EMPLOYEE', 'LWF_EMPLOYER'),
  );
  let totEmployee = 0n;
  let totEmployer = 0n;

  const lines = rows.map((employee) => {
    const employeePaise = amount(employee, 'LWF_EMPLOYEE');
    const employerPaise = amount(employee, 'LWF_EMPLOYER');
    totEmployee += employeePaise;
    totEmployer += employerPaise;
    return csvRow([
      employee.stateCode,
      employee.employeeCode,
      employee.fullName,
      rupees(employeePaise),
      rupees(employerPaise),
    ]);
  });

  const footer = csvRow(['TOTAL', '', '', rupees(totEmployee), rupees(totEmployer)]);
  return csvFile(`lwf_${periodLabel(run)}.csv`, [LWF_HEADER, ...lines, footer]);
}

// ───────────────────── TDS on salary (24Q / Form 138) ─────────────────────

export const FORM_TDS_HEADER =
  'PAN,Name,Section,Total Income,Tax,Cess,Total Tax Deducted,Date of Deduction';

/** 'YYYY-MM-DD' → 'DDMMYYYY', the date format of the statutory TDS statement. */
function ddmmyyyy(date: string): string {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(date);
  if (!match) throw new Error(`not an ISO date: ${date}`);
  return `${match[3]}${match[2]}${match[1]}`;
}

/**
 * Quarterly TDS salary statement as a CSV DATA FEED for the NSDL RPU.
 *
 * THE FORM AND THE SECTION FOLLOW THE TAX YEAR OF THE RUN, they are not
 * constants: Form 24Q under section 192 for FY 2025-26 and earlier, Form 138
 * under section 392(1) of the Income-tax Act 2025 from FY 2026-27 (1 April
 * 2026). The rule and its sources live in tds-form.ts, which is the only
 * place that knows it.
 *
 * This is NOT a signed quarterly return: no TAN, no challan, no verification,
 * and - from TY 2026-27 - no FVU. The statutory Form 138 is a FIXED-WIDTH
 * ASCII file with Annexure I (Q1-Q3) and Annexure I + Annexure II (Q4),
 * validated by FVU into a .fvu file; we do not produce that file and no FVU
 * has ever been run against ours. The header says so in the file itself, and
 * the file is named '-feed' so that nobody can mistake it for a return.
 *
 * The feed carries the conventions of the target format (amounts with 2
 * decimals, dates as ddmmyyyy) because it loses nothing by doing so: the
 * money is bigint paise and two decimals is exact, where the old whole-rupee
 * conversion rounded up to 50 paise away. The LAYOUT is still not the
 * statutory one.
 *
 * Total Income / Tax / Cess are the annual projection from the TDS trace;
 * Total Tax Deducted is the TDS actually withheld in this run (a run covers
 * one pay period), and the date of deduction is the period end.
 */
export function buildTdsExport(run: ExportRun): ExportFile {
  const form = tdsFormForPeriod(run.period);
  const rows = sorted(run.employees).filter((employee) => employee.tds !== null);
  const lines = rows.map((employee) => {
    const tds = employee.tds!;
    return csvRow([
      employee.pan ?? '',
      employee.fullName,
      form.section,
      rupeesWithPaise(tds.taxableIncomePaise),
      rupeesWithPaise(tds.taxPaise),
      rupeesWithPaise(tds.cessPaise),
      rupeesWithPaise(amount(employee, 'TDS')),
      ddmmyyyy(run.period.periodEnd),
    ]);
  });

  const header = [
    `# ${form.label} (FY ${form.financialYear}) salary data feed for the NSDL RPU - a DATA FEED, not a signed quarterly return.`,
    `# TDS section: ${form.section} of the ${form.act}.`,
    '# NOT the statutory return and NOT FVU-validated: the portal form is a fixed-width ASCII file (Annexure I for Q1-Q3, Annexure I and II for Q4) validated by FVU into a .fvu file. This CSV cannot be uploaded as a return.',
    '# Amounts are rupees to 2 decimals and dates are ddmmyyyy (the conventions of the statutory statement), not the statutory layout.',
    '# Total Tax Deducted is the TDS withheld in this run; Date of Deduction is the period end.',
  ];
  if (form.spansTwoFinancialYears) {
    header.push(
      `# WARNING: this period crosses 1 April (FY ${form.financialYear} and FY ${form.endFinancialYear}), so the TDS in it was deducted under two sections. Split it by financial year before it can be filed.`,
    );
  }

  return csvFile(`${form.fileStem}-feed_${periodLabel(run)}.csv`, [
    ...header,
    FORM_TDS_HEADER,
    ...lines,
  ]);
}

// ───────────────────────── Employee register ─────────────────────────

export const EMPLOYEE_REGISTER_HEADER =
  'Employee Code,Name,UAN,ESIC No.,Days,Gross,Deductions,Net';

/** CSV register of the run: every employee, with totals, in WHOLE RUPEES. */
export function buildEmployeeRegisterExport(run: ExportRun): ExportFile {
  const rows = sorted(run.employees);
  let totDays = 0;
  let totGross = 0n;
  let totDeductions = 0n;
  let totNet = 0n;

  const lines = rows.map((employee) => {
    const grossPaise = BigInt(employee.grossPaise);
    const deductionsPaise = BigInt(employee.deductionsPaise);
    const netPaise = BigInt(employee.netPaise);
    totDays += employee.paidDays;
    totGross += grossPaise;
    totDeductions += deductionsPaise;
    totNet += netPaise;
    return csvRow([
      employee.employeeCode,
      employee.fullName,
      employee.uan ?? '',
      employee.esicIpNumber ?? '',
      String(employee.paidDays),
      rupees(grossPaise),
      rupees(deductionsPaise),
      rupees(netPaise),
    ]);
  });

  const footer = csvRow([
    'TOTAL',
    '',
    '',
    '',
    String(totDays),
    rupees(totGross),
    rupees(totDeductions),
    rupees(totNet),
  ]);
  return csvFile(`employee-register_${periodLabel(run)}.csv`, [
    EMPLOYEE_REGISTER_HEADER,
    ...lines,
    footer,
  ]);
}
