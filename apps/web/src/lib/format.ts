/** Formatting helpers. Money is paise in, rupees out — never a float in between. */

/**
 * Paise to a bigint, for arithmetic and sorting.
 *
 * `BigInt` THROWS on anything that is not an integer string, and a money
 * display that throws is a blank page. The values come from the API as
 * bigint paise, but a display helper that can crash on a malformed value is
 * a defect waiting for the day one arrives.
 *
 * The sign matters - a delta can be negative - and nothing else does: a
 * thousands separator, a stray space or a stray decimal point must not make
 * the parse fail. Anything that is not a number becomes zero.
 */
export function paiseToBigInt(paise: string | number | null | undefined): bigint {
  if (paise === null || paise === undefined || paise === '') return 0n;
  const raw = String(paise).trim();
  const negative = raw.startsWith('-');
  const digits = raw.replace(/\D/g, '');
  if (digits.length === 0) return 0n;
  return negative ? -BigInt(digits) : BigInt(digits);
}

/** "2400000" → "24,000.00" (Indian grouping: lakh/crore). */
export function paiseToRupees(paise: string | number | null | undefined): string {
  if (paise === null || paise === undefined || paise === '') return '0.00';
  const raw = typeof paise === 'number' ? String(Math.round(paise)) : String(paise);
  const negative = raw.startsWith('-');
  const digits = (negative ? raw.slice(1) : raw).replace(/\D/g, '');
  const whole = digits.slice(0, -2) || '0';
  const fraction = digits.length > 2 ? digits.slice(-2) : digits.padStart(2, '0');
  return `${negative ? '-' : ''}${groupIndian(whole)}.${fraction}`;
}

/** Indian digit grouping: 12,34,567.89 */
export function groupIndian(whole: string): string {
  if (whole.length <= 3) return whole;
  const last3 = whole.slice(-3);
  const rest = whole.slice(0, -3);
  return `${rest.replace(/\B(?=(\d{2})+(?!\d))/g, ',')},${last3}`;
}

/** "₹24,000.00" */
export function rupees(paise: string | number | null | undefined): string {
  return `₹${paiseToRupees(paise)}`;
}

/** Compact form for dashboards: ₹24.0L, ₹1.2Cr */
export function rupeesCompact(paise: string | number | null | undefined): string {
  if (paise === null || paise === undefined || paise === '') return '₹0';
  const rupeesValue = Number(paiseToRupees(paise).replace(/,/g, '')) / 100;
  if (rupeesValue >= 1_00_00_000) return `₹${(rupeesValue / 1_00_00_000).toFixed(2)}Cr`;
  if (rupeesValue >= 1_00_000) return `₹${(rupeesValue / 1_00_000).toFixed(2)}L`;
  if (rupeesValue >= 1_000) return `₹${(rupeesValue / 1_000).toFixed(1)}K`;
  return `₹${rupeesValue.toFixed(0)}`;
}

export function formatDate(value: string | null | undefined): string {
  if (!value) return '—';
  const date = new Date(`${value.slice(0, 10)}T00:00:00Z`);
  if (Number.isNaN(date.getTime())) return value;
  return date.toLocaleDateString('en-IN', {
    day: '2-digit',
    month: 'short',
    year: 'numeric',
    timeZone: 'UTC',
  });
}

export function monthLabel(year: number, month: number): string {
  const date = new Date(Date.UTC(year, month - 1, 1));
  return date.toLocaleDateString('en-IN', { month: 'long', year: 'numeric', timeZone: 'UTC' });
}

export function percent(value: string | number): string {
  const numeric = typeof value === 'number' ? value : Number(value);
  if (!Number.isFinite(numeric)) return '0%';
  return `${(numeric * 100).toFixed(1)}%`;
}
