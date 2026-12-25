/**
 * Money properties.
 *
 * The rule this repository lives by is in `packages/money/src/index.ts`:
 *
 *   1. Money is ALWAYS an integer number of paise, carried in a bigint.
 *   2. Rates are Decimal or strings — a JS number is rejected.
 *   3. Rounding is an explicit, named operation applied at defined boundaries.
 *
 * Those three rules are properties, not examples: they hold for every amount,
 * not for the handful the example-based suite happens to use. fast-check finds
 * the boundary that a hand-written case never thought of — the half-paisa, the
 * amount that is one paisa short of a rupee, the one that rounds up.
 */
import { describe, expect, it } from 'vitest';
import * as fc from 'fast-check';
import { Decimal } from 'decimal.js';
import {
  MoneyError,
  RoundingMode,
  formatINR,
  fromDecimal,
  mulRate,
  paise,
  paiseToRupeeString,
  roundDecimalToRupee,
  roundToRupee,
  roundToTenRupees,
  rupeesToPaise,
  sum,
  toDecimal,
} from '@hrms/money';

const RUNS = 1000;

/** A non-negative amount of paise with an optional fraction of a paisa. */
const decimalAmountArb = fc
  .tuple(fc.integer({ min: 0, max: 100_000_000 }), fc.integer({ min: 0, max: 99 }))
  .map(([whole, frac]) => new Decimal(`${whole}.${frac.toString().padStart(2, '0')}`));

/** A non-negative whole number of paise. */
const paiseArb = fc.bigInt({ min: 0n, max: 100_000_000_000n }).map((n) => paise(n));

describe('money properties', () => {
  it('parses a rupee string into paise exactly, with no float anywhere', async () => {
    await fc.assert(
      fc.property(
        fc.integer({ min: 0, max: 10_000_000 }),
        fc.integer({ min: 0, max: 99 }),
        (rupees, frac) => {
          const text = `${rupees}.${frac.toString().padStart(2, '0')}`;
          const parsed = rupeesToPaise(text);
          expect(typeof parsed).toBe('bigint');
          expect(parsed).toBe(BigInt(rupees) * 100n + BigInt(frac));
          // And the grouping and the rupee sign do not change the amount.
          expect(rupeesToPaise(`₹${text}`)).toBe(parsed);
        },
      ),
      { numRuns: RUNS },
    );
  });

  it('round-trips every paise amount through its rupee string', async () => {
    await fc.assert(
      fc.property(paiseArb, (amount) => {
        const text = paiseToRupeeString(amount);
        expect(rupeesToPaise(text)).toBe(amount);
        // The formatted form carries the same amount, grouping and all.
        const formatted = formatINR(amount).replace('₹', '').replace(/,/g, '');
        expect(rupeesToPaise(formatted)).toBe(amount);
      }),
      { numRuns: RUNS },
    );
  });

  it('rounds a half-paisa away from zero, and never below the exact value', async () => {
    await fc.assert(
      fc.property(fc.integer({ min: 0, max: 10_000_000 }), (whole) => {
        const exact = new Decimal(whole);
        const half = exact.plus('0.5');
        expect(fromDecimal(half, RoundingMode.HALF_UP)).toBe(BigInt(whole) + 1n);
        expect(fromDecimal(exact, RoundingMode.HALF_UP)).toBe(BigInt(whole));
        // Below the half, it rounds down.
        const below = new Decimal(`${whole}.49`);
        expect(fromDecimal(below, RoundingMode.HALF_UP)).toBe(BigInt(whole));
        // A ceiling never rounds down.
        expect(fromDecimal(below, RoundingMode.CEIL)).toBe(BigInt(whole) + 1n);
        // A floor never rounds up.
        expect(fromDecimal(half, RoundingMode.FLOOR)).toBe(BigInt(whole));
      }),
      { numRuns: RUNS },
    );
  });

  it('rounds to a rupee without double-rounding', async () => {
    await fc.assert(
      fc.property(decimalAmountArb, (amount) => {
        const direct = roundDecimalToRupee(amount);
        // The direct route: round to the rupee in one step.
        const expected = (() => {
          const rupees = amount.div(100);
          const whole = rupees.toDecimalPlaces(0, Decimal.ROUND_HALF_UP);
          return BigInt(whole.toFixed()) * 100n;
        })();
        expect(direct).toBe(expected);
        // The naive route rounds to the paisa first and then to the rupee, and
        // that is where a boundary case moves by a whole rupee.
        const naive = roundToRupee(fromDecimal(amount));
        const difference = naive > direct ? naive - direct : direct - naive;
        expect(difference <= 100n).toBe(true);
      }),
      { numRuns: RUNS },
    );
  });

  it('rounds to a whole rupee or a whole ten rupees, never to anything else', async () => {
    await fc.assert(
      fc.property(paiseArb, (amount) => {
        expect(roundToRupee(amount) % 100n).toBe(0n);
        expect(roundToTenRupees(amount) % 1000n).toBe(0n);
        // Neither can move the amount by more than half a unit.
        const rupee = roundToRupee(amount);
        expect(rupee - amount <= 50n).toBe(true);
        expect(amount - rupee <= 50n).toBe(true);
        const ten = roundToTenRupees(amount);
        expect(ten - amount <= 500n).toBe(true);
        expect(amount - ten <= 500n).toBe(true);
      }),
      { numRuns: RUNS },
    );
  });

  it('sums money exactly, whatever order it arrives in', async () => {
    await fc.assert(
      fc.property(fc.array(fc.bigInt({ min: -1_000_000_000n, max: 1_000_000_000n }), { maxLength: 40 }), (amounts) => {
        const forwards = sum(amounts.map((a) => paise(a)));
        const backwards = sum([...amounts].reverse().map((a) => paise(a)));
        expect(forwards).toBe(backwards);
        // And it is exactly the sum of the parts.
        let manual = 0n;
        for (const a of amounts) manual += a;
        expect(forwards).toBe(manual);
        expect(typeof forwards).toBe('bigint');
      }),
      { numRuns: RUNS },
    );
  });

  it('refuses to build money out of a fractional number', async () => {
    await fc.assert(
      fc.property(fc.double({ min: 0.01, max: 1000, noNaN: true }), (value) => {
        // Whatever the double, `paise()` must not silently truncate it.
        const truncated = Math.trunc(value);
        if (!Number.isSafeInteger(value)) {
          expect(() => paise(value)).toThrow(MoneyError);
          return;
        }
        if (truncated !== value) {
          expect(() => paise(value)).toThrow(MoneyError);
        } else {
          expect(paise(value)).toBe(BigInt(value));
        }
      }),
      { numRuns: RUNS },
    );
  });

  it('refuses a JS number as a rate, so a float can never become a rate', async () => {
    await fc.assert(
      fc.property(fc.double({ min: 0.0001, max: 2, noNaN: true }), (rate) => {
        // @ts-expect-error — the type forbids numbers; the runtime guard backs it up.
        expect(() => mulRate(paise(100_00), rate)).toThrow(MoneyError);
        // The same rate written as a string is accepted and is exact.
        const asString = mulRate(paise(100_00), rate.toString());
        expect(asString.toString()).toBe(new Decimal(100_00).mul(rate.toString()).toString());
      }),
      { numRuns: RUNS },
    );
  });

  it('keeps a rate multiplication in Decimal, never in a float', async () => {
    const rateStringArb = fc
      .tuple(fc.integer({ min: 0, max: 1000 }), fc.integer({ min: 0, max: 9999 }))
      .map(([whole, frac]) => `${whole}.${frac.toString().padStart(4, '0')}`);
    await fc.assert(
      fc.property(paiseArb, rateStringArb, (amount, rate) => {
        const result = mulRate(paise(amount), rate);
        expect(result).toBeInstanceOf(Decimal);
        // The multiplication is exact, not a float.
        expect(result.toString()).toBe(new Decimal(amount.toString()).mul(rate).toString());
      }),
      { numRuns: RUNS },
    );
  });

  it('keeps exactness through a long division chain', async () => {
    await fc.assert(
      fc.property(fc.bigInt({ min: 1n, max: 1_000_000n }), (divisor) => {
        const amount = paise(100_000n);
        const third = toDecimal(amount).div(divisor.toString());
        const rounded = fromDecimal(third);
        // The division never drifts more than half a paisa.
        const error = toDecimal(rounded).minus(third).abs();
        expect(error.lte('0.5')).toBe(true);
      }),
      { numRuns: RUNS },
    );
  });
});
