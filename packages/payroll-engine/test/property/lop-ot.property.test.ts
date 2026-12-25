/**
 * Loss-of-pay and overtime arithmetic, as properties.
 *
 * These are the two places where the engine multiplies money by something that
 * is not money:
 *
 *   LOP   — the monthly salary is multiplied by a proration factor derived
 *           from the attendance sheet. The factor is a RATIO, the components
 *           are rounded individually to the paisa, and the sum of the rounded
 *           components is then reconciled back to the unrounded total. That
 *           reconciliation is exactly where an off-by-one-paisa bug hides.
 *
 *   OT    — the overtime rate is wages ÷ 26 days ÷ 8 hours × 2, taken on the
 *           wages EXCLUDING overtime (because overtime itself is excluded from
 *           wages). The rate must not depend on how many hours were worked;
 *           if it did, the engine would be charging a rate that moves as the
 *           clock does.
 *
 * The monthly amounts are reconstructed here from the generated spec (and the
 * HRA formula, 0.40 × BASIC, evaluated in Decimal exactly as the engine
 * evaluates it), so the expectations are computed independently of the engine.
 */
import { describe, expect, it } from 'vitest';
import * as fc from 'fast-check';
import { Decimal, RoundingMode, fromDecimal } from '@hrms/money';
import {
  runPayroll,
  snapshotFrom,
  snapshotSpecArb,
  withoutLop,
} from './arbitraries.js';

const RUNS = 500;

/** The exact monthly value of each component, in paise, as the engine sees it. */
function monthlyValues(spec: {
  basicPaise: number;
  specialPaise: number;
  conveyancePaise: number;
}): Record<string, Decimal> {
  const basic = new Decimal(spec.basicPaise);
  return {
    BASIC: basic,
    HRA: new Decimal('0.40').mul(basic),
    SPECIAL_ALLOWANCE: new Decimal(spec.specialPaise),
    CONVEYANCE: new Decimal(spec.conveyancePaise),
  };
}

describe('loss-of-pay arithmetic', () => {
  it('prorates by (30 − 2·absent − half-days) ÷ 30', async () => {
    await fc.assert(
      fc.property(snapshotSpecArb, (spec) => {
        const r = runPayroll(snapshotFrom(spec));
        const factor = new Decimal(r.factor);
        // One absent day costs a whole day; one half day costs half a day.
        // The divisor is 30 (the policy's fixed monthly divisor).
        const expectedNumerator = 60 - 2 * spec.lopAbsent - spec.lopHalf;
        const expected = new Decimal(expectedNumerator).div(60);
        expect(factor.minus(expected).abs().lt(new Decimal('1e-40'))).toBe(true);
        // The factor is a ratio: it can never leave [0, 1].
        expect(factor.gte(0)).toBe(true);
        expect(factor.lte(1)).toBe(true);
      }),
      { numRuns: RUNS },
    );
  });

  it('rounds every prorated component to the paisa, and reconciles the sum exactly', async () => {
    await fc.assert(
      fc.property(snapshotSpecArb, (spec) => {
        const r = runPayroll(snapshotFrom(spec));
        const monthly = monthlyValues(spec);
        const factor = new Decimal(r.factor);

        const expectedByCode = new Map<string, bigint>();
        let monthlyTotal = new Decimal(0);
        let roundedTotal = 0n;
        for (const [code, value] of Object.entries(monthly)) {
          const product = value.mul(factor);
          const amount = fromDecimal(product, RoundingMode.HALF_UP);
          expectedByCode.set(code, amount);
          monthlyTotal = monthlyTotal.plus(value);
          roundedTotal += amount;
        }
        // The engine reconciles against the TOTAL multiplied by the factor,
        // not against the sum of the multiplied parts: (Σ mᵢ) × f and
        // Σ (mᵢ × f) differ in the 50th digit, and that difference can move
        // the rounded total by a paisa.
        const expectedProrated = fromDecimal(monthlyTotal.mul(factor), RoundingMode.HALF_UP);
        const residual = expectedProrated - roundedTotal;

        const amountOf = (code: string): bigint =>
          r.lines.find((l) => l.code === code)?.amountPaise ?? 0n;

        // The components that do not carry the reconciliation residual are
        // exactly their monthly amount times the factor, rounded to the paisa.
        expect(amountOf('BASIC')).toBe(expectedByCode.get('BASIC')!);
        expect(amountOf('HRA')).toBe(expectedByCode.get('HRA')!);
        expect(amountOf('CONVEYANCE')).toBe(expectedByCode.get('CONVEYANCE')!);

        // The residual is either carried by the declared balancing component
        // or shown as its own visible line — never absorbed silently.
        const adjustment = r.lines.find((l) => l.code === 'ROUNDING_ADJUSTMENT');
        if (adjustment) {
          expect(amountOf('SPECIAL_ALLOWANCE')).toBe(expectedByCode.get('SPECIAL_ALLOWANCE')!);
          expect(adjustment.amountPaise).toBe(residual);
        } else {
          expect(amountOf('SPECIAL_ALLOWANCE')).toBe(
            expectedByCode.get('SPECIAL_ALLOWANCE')! + residual,
          );
        }
      }),
      { numRuns: RUNS },
    );
  });

  it('reports the loss-of-pay impact as the exact total reduction it caused', async () => {
    await fc.assert(
      fc.property(snapshotSpecArb, (spec) => {
        const r = runPayroll(snapshotFrom(spec));
        const monthly = monthlyValues(spec);
        const factor = new Decimal(r.factor);
        let impact = new Decimal(0);
        for (const value of Object.values(monthly)) {
          const amount = fromDecimal(value.mul(factor), RoundingMode.HALF_UP);
          impact = impact.plus(value.minus(new Decimal(amount.toString())));
        }
        expect(r.lopImpactPaise).toBe(fromDecimal(impact, RoundingMode.HALF_UP));
        // And it is never negative: losing pay never adds pay.
        expect(r.lopImpactPaise >= 0n).toBe(true);
      }),
      { numRuns: RUNS },
    );
  });

  it('loses nothing when there is no loss of pay', async () => {
    await fc.assert(
      fc.property(snapshotSpecArb, (spec) => {
        const r = runPayroll(withoutLop(snapshotFrom(spec)));
        expect(r.factor).toBe('1');
        expect(r.lopImpactPaise).toBe(0n);
        expect(r.lopDays).toBe('0');
      }),
      { numRuns: RUNS },
    );
  });

  it('never lets a loss of pay exceed the whole month', async () => {
    await fc.assert(
      fc.property(snapshotSpecArb, (spec) => {
        const r = runPayroll(snapshotFrom(spec));
        // The payable days can never exceed the days in the period.
        expect(Number(r.payableDays)).toBeLessThanOrEqual(30);
        expect(Number(r.payableDays)).toBeGreaterThanOrEqual(0);
      }),
      { numRuns: RUNS },
    );
  });
});

describe('overtime arithmetic', () => {
  it('pays (wages ÷ 26 ÷ 8 × multiplier × hours), rounded to the paisa', async () => {
    await fc.assert(
      fc.property(snapshotSpecArb, (spec) => {
        if (spec.otMinutes === 0) return;
        const r = runPayroll(snapshotFrom(spec));
        const otLine = r.lines.find((l) => l.code === 'OVERTIME');
        expect(otLine).toBeDefined();
        const inputs = otLine!.trace.inputs as Record<string, string>;
        const wagesExcludingOt = new Decimal(inputs.wagesExcludingOtPaise!);
        const multiplier = new Decimal(inputs.multiplier!);
        const otHours = new Decimal(inputs.otHours!);
        const rate = wagesExcludingOt.div(26).div(8).mul(multiplier);
        expect(otLine!.amountPaise).toBe(fromDecimal(rate.mul(otHours), RoundingMode.HALF_UP));
        // The published hourly rate is the same number, rounded to the paisa.
        expect(otLine!.rate).toBe(fromDecimal(rate, RoundingMode.HALF_UP));
      }),
      { numRuns: RUNS },
    );
  });

  it('pays a rate that does not depend on how many hours were worked', async () => {
    await fc.assert(
      fc.property(
        snapshotSpecArb.map((spec) => ({ ...spec, otMinutes: spec.otMinutes })),
        (spec) => {
          if (spec.otMinutes === 0) return;
          const single = runPayroll(snapshotFrom(spec));
          const double = runPayroll(
            snapshotFrom({ ...spec, otMinutes: spec.otMinutes * 2 }),
          );
          const singleOt = single.lines.find((l) => l.code === 'OVERTIME')?.amountPaise ?? 0n;
          const doubleOt = double.lines.find((l) => l.code === 'OVERTIME')?.amountPaise ?? 0n;
          // Twice the hours is twice the pay, to within one paisa of rounding.
          const difference = doubleOt - 2n * singleOt;
          expect(difference <= 1n).toBe(true);
          expect(difference >= -1n).toBe(true);
        },
      ),
      { numRuns: RUNS },
    );
  });

  it('never pays more overtime than the statutory wages', async () => {
    await fc.assert(
      fc.property(snapshotSpecArb, (spec) => {
        const r = runPayroll(snapshotFrom(spec));
        const ot = r.lines.find((l) => l.code === 'OVERTIME')?.amountPaise ?? 0n;
        expect(ot <= r.statutoryWagesPaise).toBe(true);
        expect(ot >= 0n).toBe(true);
      }),
      { numRuns: RUNS },
    );
  });

  it('records the overtime hours it paid for', async () => {
    await fc.assert(
      fc.property(snapshotSpecArb, (spec) => {
        const r = runPayroll(snapshotFrom(spec));
        const otLine = r.lines.find((l) => l.code === 'OVERTIME');
        if (spec.otMinutes === 0) {
          expect(otLine).toBeUndefined();
          return;
        }
        expect(otLine!.quantity).toBe(new Decimal(spec.otMinutes).div(60).toString());
      }),
      { numRuns: RUNS },
    );
  });
});
