/**
 * Exact integer-paise / parts-per-million arithmetic. Zero floats, zero Decimal singletons.
 * All money values are bigint paise; rates are bigint parts-per-million (ppm):
 *   0.12  -> 120000 ppm, 0.0833 -> 83300 ppm, 0.005 -> 5000 ppm, 0.04 -> 40000 ppm.
 */
export const PPM_DENOM = 1_000_000n;

export function parseRatePpm(rate: string): bigint {
  if (!/^-?\d+(\.\d+)?$/.test(rate)) throw new Error(`Invalid rate string: ${rate}`);
  const neg = rate.startsWith('-');
  const s = neg ? rate.slice(1) : rate;
  const parts = s.split('.');
  const whole = parts[0] ?? '0';
  const frac = parts[1] ?? '';
  if (frac.length > 6) {
    // allow exact only when remainder is zero beyond 6 decimal places
    const extra = frac.slice(6);
    if (/[1-9]/.test(extra)) throw new Error(`Rate ${rate} is finer than 1 ppm — pass explicit rational ppm`);
  }
  const ppm = BigInt(whole) * 1_000_000n + BigInt((frac.slice(0, 6) + '000000').slice(0, 6));
  return neg ? -ppm : ppm;
}

/** Half-up rounding of numerator/denominator for denominator > 0 (symmetric on negatives). */
export function roundHalfUpDiv(numerator: bigint, denominator: bigint): bigint {
  if (denominator <= 0n) throw new Error(`denominator must be positive, got ${denominator}`);
  if (numerator >= 0n) return (2n * numerator + denominator) / (2n * denominator);
  return -((2n * (-numerator) + denominator) / (2n * denominator));
}

/** Ceiling division for non-negative numerator, positive denominator. */
export function ceilDivNonNeg(numerator: bigint, denominator: bigint): bigint {
  if (numerator < 0n || denominator <= 0n) throw new Error('ceilDivNonNeg requires numerator>=0, denominator>0');
  return (numerator + denominator - 1n) / denominator;
}

export function mulPpm(amountPaise: bigint, ppm: bigint): bigint {
  return roundHalfUpDiv(amountPaise * ppm, PPM_DENOM);
}

export function mulPpmUnroundedNumerator(amountPaise: bigint, ppm: bigint): bigint {
  return amountPaise * ppm; // divide by PPM_DENOM once at caller when summing multiple rates
}

/**
 * ITA 2025 s.516: round to nearest multiple of ₹10 ignoring paise first.
 * For non-negative integer paise: rupees = floor(paise/100); nearest 10 with >=5 up.
 */
export function roundS516Paise(paiseAmount: bigint): bigint {
  if (paiseAmount < 0n) throw new Error(`s.516 rounding expects non-negative amount, got ${paiseAmount}`);
  const wholeRupees = paiseAmount / 100n;
  const nearestTenRupees = ((wholeRupees + 5n) / 10n) * 10n;
  return nearestTenRupees * 100n;
}

export function minBig(...xs: bigint[]): bigint {
  let m = xs[0]!;
  for (const x of xs) if (x < m) m = x;
  return m;
}
export function maxBig(...xs: bigint[]): bigint {
  let m = xs[0]!;
  for (const x of xs) if (x > m) m = x;
  return m;
}

export function sumBig(xs: readonly bigint[]): bigint {
  let s = 0n;
  for (const x of xs) s += x;
  return s;
}

/**
 * Deterministic largest-remainder (Hamilton) apportionment of integer total across
 * exact non-negative rational weights (weightNum[i] / weightDen).
 * Guarantees sum(result) === total when total >= 0 and all weights >= 0 and sum(weights) > 0,
 * and maximizes fairness with ties broken by lowest index (never date-of-entry dependent).
 */
export function apportionPaise(total: bigint, weights: readonly bigint[]): bigint[] {
  if (total < 0n) throw new Error('apportionPaise requires non-negative total');
  const wSum = sumBig(weights);
  if (weights.some((w) => w < 0n)) throw new Error('apportionPaise weights must be non-negative');
  if (wSum === 0n) return weights.map(() => 0n);
  const floors: bigint[] = [];
  const remainders: Array<{ rem: bigint; idx: number }> = [];
  let floorSum = 0n;
  weights.forEach((w, idx) => {
    const f = (total * w) / wSum;
    floors.push(f);
    floorSum += f;
    remainders.push({ rem: (total * w) % wSum, idx });
  });
  let left = total - floorSum; // in [0, n)
  remainders.sort((a, b) => (a.rem === b.rem ? a.idx - b.idx : a.rem > b.rem ? -1 : 1));
  for (let k = 0; k < Number(left); k++) {
    floors[remainders[k]!.idx]! += 1n;
  }
  return floors;
}
