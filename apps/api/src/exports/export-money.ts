/**
 * Paise → rupees for the statutory files.
 *
 * Every statutory text file (ECR, ESIC, PT, LWF, the TDS statement, the
 * employee register) is denominated in RUPEES, while this system stores PAISE.
 * The conversion is integer division on bigint only — no Number, no float:
 *
 *   HALF-UP:  rupees = (|paise| + 50) / 100     (bigint division truncates)
 *
 * ECR is the file where this matters: EPFO accepts whole rupees and 50 paise
 * rounds up. ESI shares were already rounded UP to the rupee by the engine, so
 * converting them HALF-UP is exact (a multiple of 100 paise never changes);
 * the export never re-rounds a share.
 *
 * The TDS statement is the one file that carries 2 decimals, because the
 * statutory form does: `rupeesWithPaise` is exact, so it rounds nothing away.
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

/**
 * The rupee amount with 2 decimals, EXACTLY - no rounding at all.
 *
 * The TDS statement wants amounts with 2 decimals (the convention of the
 * statutory Form 138), and paise ARE two decimals of a rupee, so this is
 * exact: `rupees()` would round HALF-UP to the rupee and throw away up to
 * 50 paise of every amount in the file. Bigint only, no float.
 */
export function rupeesWithPaise(value: string | bigint): string {
  const amount = typeof value === 'bigint' ? value : BigInt(value);
  const negative = amount < 0n;
  const absolute = negative ? -amount : amount;
  const whole = absolute / 100n;
  const paise = absolute % 100n;
  return `${negative ? '-' : ''}${whole}.${paise.toString().padStart(2, '0')}`;
}

/** Sum paise strings exactly. */
export function sumPaise(values: readonly (string | bigint)[]): bigint {
  let total = 0n;
  for (const value of values) total += typeof value === 'bigint' ? value : BigInt(value);
  return total;
}
