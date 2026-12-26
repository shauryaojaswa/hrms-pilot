/**
 * @hrms/money — the only sanctioned way to represent money in this system.
 *
 * Rules (enforced by types + tests, see test/money.test.ts):
 *   1. Money is ALWAYS an integer number of paise, carried in a bigint.
 *   2. Rates/percentages are Decimal or strings — a JS number is REJECTED,
 *      because a computed float (0.1 + 0.2) must never become a rate.
 *   3. Intermediate math happens in Decimal at high precision; rounding is an
 *      explicit, named operation applied at defined boundaries only.
 */
import RawDecimal from 'decimal.js';

// F-25: package-private Decimal CLONE — never mutate the global module
// singleton via Decimal.set(...), so an unrelated `import Decimal from
// 'decimal.js'` in a test or dependency cannot change payroll precision or
// rounding modes mid-process. 50 significant digits is far beyond any
// statutory need and removes intermediate drift.
export const Decimal: typeof RawDecimal = RawDecimal.clone({
  precision: 50,
  rounding: RawDecimal.ROUND_HALF_UP,
});

export type Decimal = RawDecimal;

/** Integer paise. Branded so a raw bigint cannot be passed where money is expected. */
export type Paise = bigint & { readonly __brand: 'Paise' };

export const PAISE_PER_RUPEE = 100n;
export const PAISE_PER_TEN_RUPEES = 1000n;

export const RoundingMode = {
  HALF_UP: 'HALF_UP',
  HALF_EVEN: 'HALF_EVEN',
  FLOOR: 'FLOOR',
  CEIL: 'CEIL',
  DOWN: 'DOWN',
  UP: 'UP',
} as const;
export type RoundingMode = (typeof RoundingMode)[keyof typeof RoundingMode];

const DECIMAL_ROUNDING: Record<RoundingMode, RawDecimal.Rounding> = {
  HALF_UP: Decimal.ROUND_HALF_UP,
  HALF_EVEN: Decimal.ROUND_HALF_EVEN,
  FLOOR: Decimal.ROUND_FLOOR,
  CEIL: Decimal.ROUND_CEIL,
  DOWN: Decimal.ROUND_DOWN,
  UP: Decimal.ROUND_UP,
};

export class MoneyError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'MoneyError';
  }
}

/** Build Paise from a bigint, a safe integer number, or an integer string. */
export function paise(value: bigint | number | string): Paise {
  if (typeof value === 'bigint') return value as Paise;
  if (typeof value === 'number') {
    if (!Number.isSafeInteger(value)) {
      throw new MoneyError(
        `paise() refuses non-integer or unsafe number ${value}. Money is integer paise — ` +
          `use rupeesToPaise("12.34") or a bigint.`,
      );
    }
    return BigInt(value) as Paise;
  }
  if (!/^-?\d+$/.test(value.trim())) {
    throw new MoneyError(`paise() expects an integer string, got "${value}". Use rupeesToPaise() for decimals.`);
  }
  return BigInt(value.trim()) as Paise;
}

/**
 * Parse a rupee string into paise EXACTLY (no float path).
 * Accepts "1234.56", "1,23,456.78", "₹1,234", "-12.5".
 */
export function rupeesToPaise(input: string): Paise {
  const cleaned = input.replace(/[₹,\s]/g, '').trim();
  const match = /^(-?)(\d+)(?:\.(\d{1,2}))?$/.exec(cleaned);
  if (!match) {
    throw new MoneyError(`rupeesToPaise() cannot parse "${input}" (max 2 decimal places expected).`);
  }
  const [, sign, whole, frac = ''] = match;
  const abs = BigInt(`${whole}${frac.padEnd(2, '0')}`);
  return (sign === '-' ? -abs : abs) as Paise;
}

/** Exact Decimal view of a money amount, in PAISE units. */
export function toDecimal(value: Paise | bigint): Decimal {
  return new Decimal(value.toString());
}

/** Round a Decimal (paise units) to integer paise with an explicit mode. */
export function fromDecimal(value: Decimal, mode: RoundingMode = RoundingMode.HALF_UP): Paise {
  if (!value.isFinite()) throw new MoneyError(`Cannot convert non-finite value ${value.toString()} to money.`);
  return BigInt(value.toDecimalPlaces(0, DECIMAL_ROUNDING[mode]).toFixed()) as Paise;
}

function toRate(rate: Decimal | string): Decimal {
  if (rate instanceof Decimal) return rate;
  if (typeof rate === 'number') {
    throw new MoneyError(
      'Rates must be Decimal or string, never a JS number (float creep). Write "0.12", not 0.12.',
    );
  }
  return new Decimal(rate);
}

/** money × rate → UNROUNDED Decimal (paise units). Caller rounds explicitly. */
export function mulRate(amount: Paise, rate: Decimal | string): Decimal {
  return toDecimal(amount).mul(toRate(rate));
}

/** money ÷ divisor → UNROUNDED Decimal (paise units). */
export function div(amount: Paise, divisor: Decimal | string): Decimal {
  const d = toRate(divisor);
  if (d.isZero()) throw new MoneyError('Division by zero in money math.');
  return toDecimal(amount).div(d);
}

/** Round an already-computed Decimal (paise units) to integer paise. */
export function round(value: Decimal, mode: RoundingMode = RoundingMode.HALF_UP): Paise {
  return fromDecimal(value, mode);
}

/** Round paise to a whole-rupee boundary (statutory rounding). */
export function roundToRupee(amount: Paise, mode: RoundingMode = RoundingMode.HALF_UP): Paise {
  const rupees = toDecimal(amount).div(PAISE_PER_RUPEE);
  // Intermediate is a rupee COUNT, not money; re-scale back to paise.
  return (fromDecimal(rupees, mode) * PAISE_PER_RUPEE) as Paise;
}

/** Round paise to the nearest multiple of ₹10 (Income-tax Act s.288B). */
export function roundToTenRupees(amount: Paise, mode: RoundingMode = RoundingMode.HALF_UP): Paise {
  const tens = toDecimal(amount).div(PAISE_PER_TEN_RUPEES);
  return (fromDecimal(tens, mode) * PAISE_PER_TEN_RUPEES) as Paise;
}

/**
 * Round an UNROUNDED Decimal (paise units) straight to a rupee boundary.
 * Rounding to paise first and then to rupees double-rounds and can move a
 * boundary case by one rupee — so statutory rounding must go through here.
 */
export function roundDecimalToRupee(value: Decimal, mode: RoundingMode = RoundingMode.HALF_UP): Paise {
  return (fromDecimal(value.div(PAISE_PER_RUPEE), mode) * PAISE_PER_RUPEE) as Paise;
}

/** Round an UNROUNDED Decimal (paise units) straight to a ₹10 boundary. */
export function roundDecimalToTenRupees(value: Decimal, mode: RoundingMode = RoundingMode.HALF_UP): Paise {
  return (fromDecimal(value.div(PAISE_PER_TEN_RUPEES), mode) * PAISE_PER_TEN_RUPEES) as Paise;
}

export function sum(values: readonly Paise[]): Paise {
  let total = 0n;
  for (const v of values) total += v;
  return total as Paise;
}

export function abs(value: Paise): Paise {
  return (value < 0n ? -value : value) as Paise;
}

export function isNegative(value: Paise): boolean {
  return value < 0n;
}

export function compare(a: Paise, b: Paise): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

/** "12345678" (paise) → "123456.78" (machine-readable, no grouping). */
export function paiseToRupeeString(value: Paise): string {
  const negative = value < 0n;
  const absValue = negative ? -value : value;
  const whole = absValue / PAISE_PER_RUPEE;
  const frac = (absValue % PAISE_PER_RUPEE).toString().padStart(2, '0');
  return `${negative ? '-' : ''}${whole.toString()}.${frac}`;
}

/** Indian digit grouping (12,34,567) — last three digits, then pairs. */
function groupIndian(whole: string): string {
  if (whole.length <= 3) return whole;
  const last3 = whole.slice(-3);
  const rest = whole.slice(0, -3);
  const groups: string[] = [];
  for (let i = rest.length; i > 0; i -= 2) {
    groups.unshift(rest.slice(Math.max(0, i - 2), i));
  }
  return `${groups.join(',')},${last3}`;
}

/** 12345678 paise → "₹1,23,456.78" */
export function formatINR(value: Paise, withSymbol = true): string {
  const negative = value < 0n;
  const absValue = negative ? -value : value;
  const whole = (absValue / PAISE_PER_RUPEE).toString();
  const frac = (absValue % PAISE_PER_RUPEE).toString().padStart(2, '0');
  return `${negative ? '-' : ''}${withSymbol ? '₹' : ''}${groupIndian(whole)}.${frac}`;
}

