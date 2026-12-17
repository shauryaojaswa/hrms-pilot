/**
 * Paise → whole rupees for the statutory files.
 *
 * Every statutory text file (ECR, ESIC, PT, LWF, 24Q, employee register) is
 * denominated in RUPEES, while this system stores PAISE. The conversion is
 * integer division on bigint only — no Number, no float:
 *
 *   HALF-UP:  rupees = (|paise| + 50) / 100     (bigint division truncates)
 *
 * ECR is the file where this matters: EPFO accepts whole rupees and 50 paise
 * rounds up. ESI shares were already rounded UP to the rupee by the engine, so
 * converting them HALF-UP is exact (a multiple of 100 paise never changes);
 * the export never re-rounds a share.
 */

export function paiseToRupees(value: string | bigint): bigint {
  const amount = typeof value === 'bigint' ? value : BigInt(value);
  const negative = amount < 0n;
  const absolute = negative ? -amount : amount;
  const whole = (absolute + 50n) / 100n;
  return negative ? -whole : whole;
}

/** The rupee amount as a plain integer string (no grouping, no decimals). */
export function rupees(value: string | bigint): string {
  return paiseToRupees(value).toString();
}

/** Sum paise strings exactly. */
export function sumPaise(values: readonly (string | bigint)[]): bigint {
  let total = 0n;
  for (const value of values) total += typeof value === 'bigint' ? value : BigInt(value);
  return total;
}
