/**
 * Rupees ↔ paise conversion for the UI.
 *
 * Money crosses the API boundary as an integer paise string. The UI lets
 * people type rupees, so every conversion happens here with BigInt string
 * arithmetic. There is deliberately no `parseFloat` / `Number` on money in
 * this module (or anywhere in the employees module).
 */

const RUPEE_RE = /^-?\d+(?:\.\d{1,2})?$/;
const PAISE_RE = /^-?\d+$/;

/** Strips the currency symbol, spaces and Indian grouping commas. */
export function cleanRupeeInput(raw: string): string {
  return raw.replace(/[\s₹,]/g, '');
}

/**
 * "24000" → "2400000", "24000.5" → "2400050", "1,23,456.78" → "12345678".
 * Returns null when the text is not a valid rupee amount (max 2 decimals).
 */
export function rupeesToPaise(raw: string): string | null {
  const cleaned = cleanRupeeInput(raw);
  if (!RUPEE_RE.test(cleaned)) return null;
  const negative = cleaned.startsWith('-');
  const unsigned = negative ? cleaned.slice(1) : cleaned;
  const [whole = '0', fraction = ''] = unsigned.split('.');
  const paise = BigInt(whole || '0') * 100n + BigInt(fraction.padEnd(2, '0') || '0');
  return (negative ? -paise : paise).toString();
}

/** "2400000" → "24000.00" (an input value, no grouping). */
export function paiseToRupeeInput(paise: string | number | null | undefined): string {
  if (paise === null || paise === undefined || paise === '') return '';
  const raw = String(paise).trim();
  if (!PAISE_RE.test(raw)) return '';
  const value = BigInt(raw);
  const negative = value < 0n;
  const abs = negative ? -value : value;
  const fraction = (abs % 100n).toString().padStart(2, '0');
  return `${negative ? '-' : ''}${abs / 100n}.${fraction}`;
}

export function isPaiseString(value: unknown): value is string {
  return typeof value === 'string' && PAISE_RE.test(value);
}

/** Exact sum of integer paise strings. Invalid entries are ignored. */
export function addPaise(values: readonly (string | null | undefined)[]): string {
  let total = 0n;
  for (const value of values) {
    if (value && PAISE_RE.test(value)) total += BigInt(value);
  }
  return total.toString();
}

/** Sums values and reports how many were invalid (for "fix amounts" hints). */
export function sumPaise(values: readonly (string | null | undefined)[]): {
  total: string;
  invalid: number;
} {
  let total = 0n;
  let invalid = 0;
  for (const value of values) {
    if (value === null || value === undefined || value === '') {
      invalid += 1;
    } else if (PAISE_RE.test(value)) {
      total += BigInt(value);
    } else {
      invalid += 1;
    }
  }
  return { total: total.toString(), invalid };
}

/** Integer half of a paise amount (truncating), for the 50% rule hint. */
export function halfPaise(paise: string): string {
  if (!PAISE_RE.test(paise)) return '0';
  return (BigInt(paise) / 2n).toString();
}

/** -1, 0 or 1. */
export function comparePaise(a: string, b: string): number {
  const left = PAISE_RE.test(a) ? BigInt(a) : 0n;
  const right = PAISE_RE.test(b) ? BigInt(b) : 0n;
  return left < right ? -1 : left > right ? 1 : 0;
}

export function isNegativePaise(paise: string | null): boolean {
  return paise !== null && PAISE_RE.test(paise) && BigInt(paise) < 0n;
}
