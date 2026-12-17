/**
 * Plain-text payslip + Indian number-to-words.
 *
 * The text document is fixed width (64 columns) so it survives being pasted
 * into WhatsApp/SMS or appended to a bank file. Amounts still come from
 * @hrms/money's Indian-grouping formatter; the word form walks the integer
 * digits (crore / lakh / thousand) with bigint math, so no float is involved.
 */
import { formatINR, paise } from '@hrms/money';
import type { PayslipLine, PayslipModel } from './model.js';

const WIDTH = 64;

const ONES = [
  'Zero', 'One', 'Two', 'Three', 'Four', 'Five', 'Six', 'Seven', 'Eight', 'Nine',
  'Ten', 'Eleven', 'Twelve', 'Thirteen', 'Fourteen', 'Fifteen', 'Sixteen',
  'Seventeen', 'Eighteen', 'Nineteen',
] as const;

const TENS = [
  '', '', 'Twenty', 'Thirty', 'Forty', 'Fifty', 'Sixty', 'Seventy', 'Eighty', 'Ninety',
] as const;

const inr = (value: bigint): string => formatINR(paise(value));

function twoDigits(value: number): string {
  if (value < 20) return ONES[value] ?? '';
  const tens = TENS[Math.floor(value / 10)] ?? '';
  const ones = value % 10;
  return ones === 0 ? tens : `${tens} ${ONES[ones] ?? ''}`;
}

/** Whole rupees → words in the Indian numbering system (crore/lakh/thousand). */
function indianWords(value: bigint): string {
  if (value === 0n) return 'Zero';

  const parts: string[] = [];

  const crore = value / 10000000n;
  let rest = value % 10000000n;
  const lakh = rest / 100000n;
  rest %= 100000n;
  const thousand = rest / 1000n;
  rest %= 1000n;
  const hundred = rest / 100n;
  const last = rest % 100n;

  // Recursing on the crore part keeps very large amounts readable
  // ("One Hundred Crore") without ever leaving bigint arithmetic.
  if (crore > 0n) parts.push(`${indianWords(crore)} Crore`);
  if (lakh > 0n) parts.push(`${twoDigits(Number(lakh))} Lakh`);
  if (thousand > 0n) parts.push(`${twoDigits(Number(thousand))} Thousand`);
  if (hundred > 0n) parts.push(`${ONES[Number(hundred)] ?? ''} Hundred`);
  if (last > 0n) parts.push(twoDigits(Number(last)));

  return parts.join(' ');
}

/**
 * "₹1,23,45,678" worth of paise → "Rupees One Crore Twenty Three Lakh Forty
 * Five Thousand Six Hundred Seventy Eight Only".
 */
export function formatIndianWords(amountPaise: bigint): string {
  const negative = amountPaise < 0n;
  const absolute = negative ? -amountPaise : amountPaise;
  const rupees = absolute / 100n;
  const fraction = absolute % 100n;

  let words = `Rupees ${indianWords(rupees)}`;
  if (fraction > 0n) words += ` and Paise ${twoDigits(Number(fraction))}`;
  words += ' Only';

  return negative ? `Minus ${words}` : words;
}

function rule(char = '='): string {
  return char.repeat(WIDTH);
}

function center(text: string): string {
  if (text.length >= WIDTH) return text.slice(0, WIDTH);
  return `${' '.repeat(Math.floor((WIDTH - text.length) / 2))}${text}`;
}

function labelValue(label: string, value: string): string {
  return `  ${`${label}:`.padEnd(16)}${value}`;
}

function amountRow(label: string, amount: string): string {
  const indent = '  ';
  const space = Math.max(1, WIDTH - indent.length - amount.length);
  const clipped = label.length > space - 1 ? label.slice(0, Math.max(0, space - 1)) : label;
  return `${indent}${clipped.padEnd(space)}${amount}`;
}

function wrapText(text: string, width: number): string[] {
  const lines: string[] = [];
  let current = '';
  for (const word of text.split(/\s+/)) {
    if (current === '') current = word;
    else if (current.length + 1 + word.length <= width) current += ` ${word}`;
    else {
      lines.push(current);
      current = word;
    }
  }
  if (current !== '') lines.push(current);
  return lines;
}

function compareText(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

function lineBlock(title: string, lines: readonly PayslipLine[]): string[] {
  const body = lines.length
    ? lines.map((line) => amountRow(`${line.code} - ${line.label}`, inr(line.amountPaise)))
    : ['  (none)'];
  return [title, ...body];
}

export function renderPayslipText(model: PayslipModel): string {
  const out: string[] = [];
  const push = (...lines: string[]): void => {
    out.push(...lines);
  };

  push(rule('='));
  push(center(model.company.name));
  for (const address of model.company.addressLines ?? []) push(center(address));
  const companyIds = [
    model.company.gstin ? `GSTIN ${model.company.gstin}` : '',
    model.company.pan ? `PAN ${model.company.pan}` : '',
  ]
    .filter(Boolean)
    .join('  ');
  if (companyIds) push(center(companyIds));
  const statutoryIds = [
    model.company.pfCode ? `PF ${model.company.pfCode}` : '',
    model.company.esiCode ? `ESI ${model.company.esiCode}` : '',
  ]
    .filter(Boolean)
    .join('  ');
  if (statutoryIds) push(center(statutoryIds));
  push(rule('='));
  push(`PAYSLIP FOR ${model.period.label.toUpperCase()}`);
  push(`Period: ${model.period.periodStart} to ${model.period.periodEnd}`);
  push(rule('-'));

  push('EMPLOYEE');
  push(labelValue('Code', model.employee.employeeCode));
  push(labelValue('Name', model.employee.fullName));
  if (model.employee.designation) push(labelValue('Designation', model.employee.designation));
  if (model.employee.department) push(labelValue('Department', model.employee.department));
  if (model.employee.location) push(labelValue('Location', model.employee.location));
  if (model.employee.dateOfJoining) push(labelValue('Joining', model.employee.dateOfJoining));
  if (model.employee.bankAccountLast4) {
    push(labelValue('Bank A/C', `XXXX${model.employee.bankAccountLast4}`));
  }
  push(rule('-'));

  push(...lineBlock('EARNINGS', model.earnings));
  push(rule('-'));
  push(...lineBlock('DEDUCTIONS', model.deductions));
  push(rule('-'));
  push(...lineBlock('EMPLOYER CONTRIBUTIONS', model.employerContributions));
  if (model.informational.length > 0) {
    push(rule('-'));
    push(...lineBlock('INFORMATION', model.informational));
  }
  push(rule('-'));

  push('TOTALS');
  push(amountRow('Gross Earnings', inr(model.totals.grossPaise)));
  push(amountRow('Total Deductions', inr(model.totals.totalDeductionsPaise)));
  push(amountRow('Net Payable', inr(model.totals.netPaise)));
  push(amountRow('Employer Cost', inr(model.totals.employerCostPaise)));
  for (const line of wrapText(
    `Net payable in words: ${formatIndianWords(model.totals.netPaise)}`,
    WIDTH - 2,
  )) {
    push(`  ${line}`);
  }
  push(rule('-'));

  push('ATTENDANCE');
  push(labelValue('Payable Days', model.attendance.payableDays));
  push(labelValue('LOP Days', model.attendance.lopDays));
  push(labelValue('Factor', model.attendance.factor));

  if (model.warnings.length > 0) {
    push(rule('-'));
    push('WARNINGS');
    for (const warning of model.warnings) {
      for (const [index, line] of wrapText(warning, WIDTH - 4).entries()) {
        push(`  ${index === 0 ? '- ' : '  '}${line}`);
      }
    }
  }

  push(rule('-'));
  push('RULE PACK VERSIONS');
  // Locale-independent sort keeps the footer byte-identical everywhere.
  const versions = Object.entries(model.rulePackVersions).sort(([a], [b]) => compareText(a, b));
  if (versions.length === 0) push('  (none)');
  for (const [code, version] of versions) push(labelValue(code, version));

  push(rule('='));
  return `${out.join('\n')}\n`;
}
