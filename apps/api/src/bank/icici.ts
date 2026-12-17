/**
 * ICICI Bank bulk NEFT upload — CSV (comma separated, one header row).
 *
 * Columns, in order:
 *   1  S.No                     1-based serial number
 *   2  Beneficiary Name         free text (CSV quoted when needed)
 *   3  Beneficiary Account Number  full account number
 *   4  IFSC Code                11 chars
 *   5  Amount (INR)             rupees with 2 decimals, e.g. 24000.00
 *   6  Payment Mode            literal "NEFT"
 *   7  Narration               free text
 *   8  Value Date              DD/MM/YYYY
 *
 * `\n` line endings, trailing newline. The header is emitted even for an empty
 * file so a malformed upload is rejected by the bank rather than silently
 * accepted as an empty payment.
 *
 * UNVERIFIED: documented, self-consistent layout; not ICICI's published
 * template. Reconcile before the first real payment.
 */
import {
  csvCell,
  dayFirstDate,
  formatRupees,
  sanitizeText,
  type BankFileInput,
} from './bank-types.js';

const HEADER = [
  'S.No',
  'Beneficiary Name',
  'Beneficiary Account Number',
  'IFSC Code',
  'Amount (INR)',
  'Payment Mode',
  'Narration',
  'Value Date',
].join(',');

export function buildIciciFile(input: BankFileInput): string {
  const rows = input.lines.map((line, index) =>
    [
      (index + 1).toString(),
      csvCell(sanitizeText(line.beneficiaryName, 60)),
      csvCell(sanitizeText(line.accountNumber, 34)),
      csvCell(sanitizeText(line.ifsc, 11)),
      formatRupees(line.amountPaisa),
      'NEFT',
      csvCell(sanitizeText(line.narration, 60)),
      dayFirstDate(input.valueDate),
    ].join(','),
  );
  return [HEADER, ...rows].join('\n') + '\n';
}
