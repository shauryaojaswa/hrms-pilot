/**
 * HDFC bulk-payment file — FIXED WIDTH, one record per line.
 *
 * Layout (all text ASCII, space padded unless stated, `\n` line endings):
 *
 * HEADER (90 chars)
 *   #  field                    width  format
 *   1  record type                 1   literal "H"
 *   2  file creation date         8   YYYYMMDD
 *   3  debit account             20   left aligned, space padded
 *   4  company name             40   left aligned, space padded
 *   5  detail record count       6   zero padded
 *   6  control total            15   rupees with 2 decimals, zero padded
 *
 * DETAIL (129 chars)
 *   1  record type                 1   literal "D"
 *   2  beneficiary account       20   left aligned, space padded
 *   3  IFSC                      11   left aligned, space padded
 *   4  amount                    15   rupees with 2 decimals, zero padded
 *   5  beneficiary name          40   left aligned, space padded
 *   6  narration                 30   left aligned, space padded
 *   7  employee code             12   left aligned, space padded
 *
 * TRAILER (22 chars)
 *   1  record type                 1   literal "T"
 *   2  detail record count         6   zero padded
 *   3  control total              15   rupees with 2 decimals, zero padded
 *
 * UNVERIFIED: this layout is a documented, self-consistent implementation, not
 * a copy of HDFC's current published specification. It MUST be reconciled with
 * HDFC's official bulk-upload template before the first real payment.
 */
import {
  compactDate,
  controlTotal,
  formatRupees,
  padLeft,
  padRight,
  sanitizeText,
  type BankFileInput,
} from './bank-types.js';

export function buildHdfcFile(input: BankFileInput): string {
  const lines = input.lines;
  const total = formatRupees(controlTotal(lines));
  const count = lines.length.toString();

  const header =
    'H' +
    compactDate(input.valueDate) +
    padRight(sanitizeText(input.debitAccount ?? '', 20), 20) +
    padRight(sanitizeText(input.companyName, 40), 40) +
    padLeft(count, 6) +
    padLeft(total, 15);

  const details = lines.map(
    (line) =>
      'D' +
      padRight(sanitizeText(line.accountNumber, 20), 20) +
      padRight(sanitizeText(line.ifsc, 11), 11) +
      padLeft(formatRupees(line.amountPaisa), 15) +
      padRight(sanitizeText(line.beneficiaryName, 40), 40) +
      padRight(sanitizeText(line.narration, 30), 30) +
      padRight(sanitizeText(line.employeeCode, 12), 12),
  );

  const trailer = 'T' + padLeft(count, 6) + padLeft(total, 15);

  return [header, ...details, trailer].join('\n') + '\n';
}
