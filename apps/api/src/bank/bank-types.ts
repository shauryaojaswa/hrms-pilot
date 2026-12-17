/**
 * Bank file primitives.
 *
 * A bank file is a payment instruction: it is the one artifact in this system
 * that moves money. Two rules follow from that:
 *
 *   1. the builders are PURE (input → exact bytes), so a fabricated batch can
 *      be asserted character-for-character in a unit test;
 *   2. the full account number only ever appears inside the file body. Every
 *      API shape uses maskAccountNumber(); the database stores only the mask
 *      on disbursement_lines.
 *
 * Money is bigint paise internally. Banks want rupees with two decimals, so
 * formatRupees() is exact integer arithmetic — never a float.
 */
import { createHash } from 'node:crypto';

export type BankFormat = 'HDFC' | 'ICICI' | 'SBI' | 'AXIS' | 'CSV';

export const BANK_FORMATS: readonly BankFormat[] = ['HDFC', 'ICICI', 'SBI', 'AXIS', 'CSV'];

export function isBankFormat(value: unknown): value is BankFormat {
  return typeof value === 'string' && (BANK_FORMATS as readonly string[]).includes(value);
}

export interface BankFileLine {
  /** disbursement_lines.id — keeps the file traceable back to the batch. */
  lineId: string;
  employeeCode: string;
  beneficiaryName: string;
  /**
   * FULL account number, read from employee_bank_accounts (ACTIVE + primary).
   * It is written into the bank file and nowhere else.
   */
  accountNumber: string;
  ifsc: string;
  amountPaisa: bigint;
  narration: string;
}

export interface BankFileInput {
  batchId: string;
  /** Payment value date, YYYY-MM-DD. */
  valueDate: string;
  companyName: string;
  /**
   * The company's debit account. There is no tenant bank-account table in this
   * schema yet, so the service passes nothing and the field is left blank; a
   * real deployment must configure it before the file is usable.
   */
  debitAccount?: string;
  lines: readonly BankFileLine[];
}

export interface BuiltBankFile {
  format: BankFormat;
  content: string;
  controlTotalPaisa: bigint;
  lineCount: number;
  fileHash: string;
}

/** Paise → "1234.56" rupees, exact integer arithmetic. */
export function formatRupees(amountPaisa: bigint): string {
  const negative = amountPaisa < 0n;
  const absolute = negative ? -amountPaisa : amountPaisa;
  const rupees = absolute / 100n;
  const paise = absolute % 100n;
  return `${negative ? '-' : ''}${rupees.toString()}.${paise.toString().padStart(2, '0')}`;
}

/** The control total: the sum the bank cross-checks against the file. */
export function controlTotal(lines: readonly BankFileLine[]): bigint {
  return lines.reduce((sum, line) => sum + line.amountPaisa, 0n);
}

export function sha256Hex(text: string): string {
  return createHash('sha256').update(text, 'utf8').digest('hex');
}

/**
 * "123456789012" → "XXXXXXXX9012". Short values are fully masked. The last four
 * digits are what an operator needs to recognise an account in the UI; nothing
 * more is ever exposed.
 */
export function maskAccountNumber(accountNumber: string): string {
  const value = accountNumber.trim();
  if (value.length === 0) return '';
  if (value.length <= 4) return 'X'.repeat(value.length);
  return 'X'.repeat(value.length - 4) + value.slice(-4);
}

/** Strip control/non-ASCII characters and clamp to the field width. */
export function sanitizeText(value: string, maxLength: number): string {
  const cleaned = value
    .replace(/[\r\n\t]+/g, ' ')
    // eslint-disable-next-line no-control-regex
    .replace(/[^\x20-\x7E]/g, '')
    .trim();
  return cleaned.length > maxLength ? cleaned.slice(0, maxLength) : cleaned;
}

export function padRight(value: string, width: number): string {
  return value.length >= width ? value.slice(0, width) : value + ' '.repeat(width - value.length);
}

export function padLeft(value: string, width: number, fill = '0'): string {
  return value.length >= width ? value.slice(value.length - width) : fill.repeat(width - value.length) + value;
}

/** YYYY-MM-DD → YYYYMMDD. */
export function compactDate(valueDate: string): string {
  return valueDate.replace(/-/g, '');
}

/** YYYY-MM-DD → DD/MM/YYYY (the form Indian bank portals usually ask for). */
export function dayFirstDate(valueDate: string): string {
  const [year, month, day] = valueDate.split('-');
  return `${day ?? ''}/${month ?? ''}/${year ?? ''}`;
}

/**
 * Stable line order: employee code, then line id. Without this the file bytes
 * (and therefore the file hash) would depend on row order from Postgres.
 */
export function orderedLines(lines: readonly BankFileLine[]): BankFileLine[] {
  return [...lines].sort(
    (a, b) => a.employeeCode.localeCompare(b.employeeCode) || a.lineId.localeCompare(b.lineId),
  );
}

/** RFC-4180-ish CSV cell: quote when needed, double embedded quotes. */
export function csvCell(value: string): string {
  return /[",\r\n]/.test(value) ? `"${value.replace(/"/g, '""')}"` : value;
}
