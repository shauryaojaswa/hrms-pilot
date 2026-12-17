/**
 * Axis Bank bulk payment upload — PIPE DELIMITED (not CSV: `|` is the
 * separator and the bank's template is position-based, so no quoting).
 *
 * Columns, in order:
 *   1  ACCOUNT          full beneficiary account number
 *   2  IFSC             11 chars
 *   3  BENEFICIARY      free text, `|` replaced by space
 *   4  AMOUNT           rupees with 2 decimals, e.g. 24000.00
 *   5  NARRATION        free text, `|` replaced by space
 *   6  EMPLOYEE_CODE    our reference, echoed back by the bank
 *
 * `\n` line endings, trailing newline.
 *
 * UNVERIFIED: documented, self-consistent layout; not Axis' published
 * template. Reconcile before the first real payment.
 */
import { formatRupees, sanitizeText, type BankFileInput } from './bank-types.js';

const HEADER = 'ACCOUNT|IFSC|BENEFICIARY|AMOUNT|NARRATION|EMPLOYEE_CODE';

function pipeSafe(value: string, maxLength: number): string {
  return sanitizeText(value, maxLength).replace(/\|/g, ' ');
}

export function buildAxisFile(input: BankFileInput): string {
  const rows = input.lines.map((line) =>
    [
      pipeSafe(line.accountNumber, 34),
      pipeSafe(line.ifsc, 11),
      pipeSafe(line.beneficiaryName, 60),
      formatRupees(line.amountPaisa),
      pipeSafe(line.narration, 60),
      pipeSafe(line.employeeCode, 20),
    ].join('|'),
  );
  return [HEADER, ...rows].join('\n') + '\n';
}
