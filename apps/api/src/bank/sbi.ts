/**
 * SBI corporate-payment file — FIXED WIDTH (deliberately different widths from
 * HDFC so the two builders can never be swapped silently).
 *
 * Layout (all text ASCII, space padded unless stated, `\n` line endings):
 *
 * HEADER (84 chars)
 *   #  field                    width  format
 *   1  record type                 1   literal "H"
 *   2  value date                 8   YYYYMMDD
 *   3  debit account             18   left aligned, space padded
 *   4  company name             35   left aligned, space padded
 *   5  detail record count       6   zero padded
 *   6  control total            16   rupees with 2 decimals, zero padded
 *
 * DETAIL (112 chars)
 *   1  record type                 1   literal "D"
 *   2  serial number              6   zero padded, 1-based
 *   3  beneficiary account       18   left aligned, space padded
 *   4  IFSC                      11   left aligned, space padded
 *   5  amount                    16   rupees with 2 decimals, zero padded
 *   6  beneficiary name          35   left aligned, space padded
 *   7  narration                 25   left aligned, space padded
 *
 * TRAILER (23 chars)
 *   1  record type                 1   literal "T"
 *   2  detail record count         6   zero padded
 *   3  control total              16   rupees with 2 decimals, zero padded
 *
 * UNVERIFIED: self-consistent documented layout, not SBI's official spec.
 * Reconcile with SBI's corporate net-banking template before a real payment.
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

export function buildSbiFile(input: BankFileInput): string {
  const lines = input.lines;
  const total = formatRupees(controlTotal(lines));
  const count = lines.length.toString();

  const header =
    'H' +
    compactDate(input.valueDate) +
    padRight(sanitizeText(input.debitAccount ?? '', 18), 18) +
    padRight(sanitizeText(input.companyName, 35), 35) +
    padLeft(count, 6) +
    padLeft(total, 16);

  const details = lines.map(
    (line, index) =>
      'D' +
      padLeft((index + 1).toString(), 6) +
      padRight(sanitizeText(line.accountNumber, 18), 18) +
      padRight(sanitizeText(line.ifsc, 11), 11) +
      padLeft(formatRupees(line.amountPaisa), 16) +
      padRight(sanitizeText(line.beneficiaryName, 35), 35) +
      padRight(sanitizeText(line.narration, 25), 25),
  );

  const trailer = 'T' + padLeft(count, 6) + padLeft(total, 16);

  return [header, ...details, trailer].join('\n') + '\n';
}
