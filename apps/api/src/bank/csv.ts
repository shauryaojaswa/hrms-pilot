/**
 * Generic CSV bank file — the portable fallback when a bank's own layout is not
 * yet wired. It is intentionally explicit: both paise and rupees, the batch id
 * and the employee code, so a human can reconcile it against the batch.
 *
 * Columns, in order:
 *   1  employee_code
 *   2  beneficiary_name
 *   3  account_number      full account number
 *   4  ifsc
 *   5  amount_paisa        integer paise (exact)
 *   6  amount_rupees       rupees with 2 decimals (what a bank portal expects)
 *   7  narration
 *   8  batch_id
 *
 * `\n` line endings, trailing newline, RFC-4180 quoting for text cells.
 *
 * This is NOT a bank template: it is a reconciliation/interchange file.
 */
import { csvCell, formatRupees, sanitizeText, type BankFileInput } from './bank-types.js';

const HEADER =
  'employee_code,beneficiary_name,account_number,ifsc,amount_paisa,amount_rupees,narration,batch_id';

export function buildCsvFile(input: BankFileInput): string {
  const rows = input.lines.map((line) =>
    [
      csvCell(sanitizeText(line.employeeCode, 20)),
      csvCell(sanitizeText(line.beneficiaryName, 60)),
      csvCell(sanitizeText(line.accountNumber, 34)),
      csvCell(sanitizeText(line.ifsc, 11)),
      line.amountPaisa.toString(),
      formatRupees(line.amountPaisa),
      csvCell(sanitizeText(line.narration, 60)),
      csvCell(input.batchId),
    ].join(','),
  );
  return [HEADER, ...rows].join('\n') + '\n';
}
