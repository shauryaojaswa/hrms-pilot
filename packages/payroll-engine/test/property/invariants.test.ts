/**
 * Engine property invariants — fast-check edition.
 *
 * This file used to generate 300 fixed cases with a hand-rolled `mulberry32`
 * PRNG and assert each invariant case-by-case in its own `it()` block. When an
 * invariant broke, the failure said "seed 1002, index 47" and re-deriving the
 * case was manual work. The same invariants are now PROPERTIES: fast-check
 * searches a much wider input space and, on failure, SHRINKS the input to the
 * smallest one that still breaks the law.
 *
 * Nothing was dropped in the conversion. Every invariant the old suite
 * asserted is asserted here, and two of them are now asserted UNCONDITIONALLY
 * instead of only for the subset of employees that happened to trigger them:
 *
 *   old: `if (c.snapshot.pf.applicable)`      new: always (and the
 *                                                not-applicable case is
 *                                                asserted to be zero)
 *   old: `if (c.lopAbsent > 0 || c.lopHalf > 0)` new: always (the LOP-free
 *                                                case is compared to itself)
 *
 * The generator (see `arbitraries.ts`) keeps the original value ranges and the
 * original salary structure, so these are the same invariants over the same
 * kind of data - only wider, and shrinking.
 */
import { describe, expect, it } from 'vitest';
import * as fc from 'fast-check';
import {
  PERIOD,
  POLICY,
  STRUCTURE,
  roundTwelvePercentToRupee,
  runPayroll,
  snapshotArb,
  snapshotFrom,
  snapshotSpecArb,
  withoutLop,
} from './arbitraries.js';
import type { PayrollResult } from '@hrms/payroll-engine';

/** PF wage ceiling from 17 Sep 2026 (S.O. 5109(E)) — ₹25,000. */
const PF_CEILING_PAISE = 2_500_000n;

const RUNS = 500;

function lineAmount(result: PayrollResult, code: string): bigint {
  return result.lines.find((l) => l.code === code)?.amountPaise ?? 0n;
}

describe('engine property invariants (fast-check)', () => {
  it('totals reconcile exactly, in paise', async () => {
    await fc.assert(
      fc.property(snapshotArb, (snapshot) => {
        const r = runPayroll(snapshot);
        const earnSum = r.lines
          .filter((l) => l.kind === 'EARNING')
          .reduce((t, l) => t + l.amountPaise, 0n);
        const dedSum = r.lines
          .filter((l) => l.kind === 'DEDUCTION')
          .reduce((t, l) => t + l.amountPaise, 0n);
        const empSum = r.lines
          .filter((l) => l.kind === 'EMPLOYER')
          .reduce((t, l) => t + l.amountPaise, 0n);
        expect(earnSum).toBe(r.grossPaise);
        expect(dedSum).toBe(r.employeeDeductionsPaise);
        expect(r.netPaise).toBe(r.grossPaise - r.employeeDeductionsPaise);
        expect(empSum).toBe(r.employerContributionsPaise);
      }),
      { numRuns: RUNS },
    );
  });

  it('is deterministic: the same snapshot gives the same hashes and the same lines', async () => {
    await fc.assert(
      fc.property(snapshotArb, (snapshot) => {
        const r1 = runPayroll(snapshot);
        const r2 = runPayroll(snapshot);
        expect(r1.inputHash).toBe(r2.inputHash);
        expect(r1.outputHash).toBe(r2.outputHash);
        expect(r1.lines.length).toBe(r2.lines.length);
        for (let i = 0; i < r1.lines.length; i++) {
          expect(r1.lines[i]!.amountPaise).toBe(r2.lines[i]!.amountPaise);
        }
      }),
      { numRuns: RUNS },
    );
  });

  it('never turns money into a float', async () => {
    await fc.assert(
      fc.property(snapshotArb, (snapshot) => {
        const r = runPayroll(snapshot);
        for (const l of r.lines) {
          expect(typeof l.amountPaise).toBe('bigint');
        }
        expect(typeof r.grossPaise).toBe('bigint');
        expect(typeof r.netPaise).toBe('bigint');
        expect(typeof r.statutoryWagesPaise).toBe('bigint');
        expect(typeof r.employeeDeductionsPaise).toBe('bigint');
        expect(typeof r.employerContributionsPaise).toBe('bigint');
      }),
      { numRuns: RUNS },
    );
  });

  it('never produces a negative earning, deduction or employer contribution', async () => {
    await fc.assert(
      fc.property(snapshotArb, (snapshot) => {
        const r = runPayroll(snapshot);
        for (const l of r.lines) {
          if (l.kind === 'EARNING' || l.kind === 'DEDUCTION' || l.kind === 'EMPLOYER') {
            expect(l.amountPaise >= 0n).toBe(true);
          }
        }
      }),
      { numRuns: RUNS },
    );
  });

  it('gives every line a trace with a rule', async () => {
    await fc.assert(
      fc.property(snapshotArb, (snapshot) => {
        const r = runPayroll(snapshot);
        for (const l of r.lines) {
          expect(typeof l.trace?.rule).toBe('string');
          expect((l.trace?.rule ?? '').length > 0).toBe(true);
        }
      }),
      { numRuns: RUNS },
    );
  });

  it('records every rule-pack version that was applied', async () => {
    await fc.assert(
      fc.property(snapshotArb, (snapshot) => {
        const r = runPayroll(snapshot);
        for (const k of ['WAGES', 'TDS', 'PT', 'LWF', 'PF', 'ESI', 'GRATUITY', 'BONUS']) {
          expect(r.rulePackVersions[k]).toBeTruthy();
        }
      }),
      { numRuns: RUNS },
    );
  });

  it('pays overtime only when there was overtime, and pays more than zero when there was', async () => {
    await fc.assert(
      fc.property(snapshotArb, (snapshot) => {
        const r = runPayroll(snapshot);
        const otLine = r.lines.find((l) => l.code === 'OVERTIME');
        if (snapshot.attendance.otMinutes === 0) {
          expect(otLine).toBeUndefined();
        } else {
          expect(otLine).toBeDefined();
          expect(otLine!.amountPaise > 0n).toBe(true);
        }
      }),
      { numRuns: RUNS },
    );
  });

  it('contributes exactly 12% of the contribution wage, rounded to the nearest rupee', async () => {
    await fc.assert(
      fc.property(snapshotSpecArb, (spec) => {
        const r = runPayroll(snapshotFrom(spec));
        const pfEmp = lineAmount(r, 'PF_EMPLOYEE');
        if (!spec.pfApplicable) {
          expect(pfEmp).toBe(0n);
          return;
        }
        // The ceiling is applied to the SEGMENT wages; with one PF pack in
        // force (November 2026) the segment wages are the statutory wages.
        const contributionWage =
          spec.wageBasis === 'CEILING'
            ? (r.statutoryWagesPaise < PF_CEILING_PAISE
                ? r.statutoryWagesPaise
                : PF_CEILING_PAISE)
            : r.statutoryWagesPaise;
        expect(pfEmp).toBe(roundTwelvePercentToRupee(contributionWage));
        // And the contribution can never exceed 12% of the wages by more than
        // the one rupee that the statutory rounding can add.
        expect(pfEmp <= (r.statutoryWagesPaise * 12n) / 100n + 100n).toBe(true);
        expect(pfEmp >= 0n).toBe(true);
      }),
      { numRuns: RUNS },
    );
  });

  it('never lets loss of pay increase gross pay or statutory wages', async () => {
    await fc.assert(
      fc.property(snapshotArb, (snapshot) => {
        const withLop = runPayroll(snapshot);
        const noLop = runPayroll(withoutLop(snapshot));
        expect(noLop.grossPaise >= withLop.grossPaise).toBe(true);
        expect(noLop.statutoryWagesPaise >= withLop.statutoryWagesPaise).toBe(true);
      }),
      { numRuns: RUNS },
    );
  });

  it('raises a BLOCKER whenever net pay would go negative', async () => {
    await fc.assert(
      fc.property(snapshotArb, (snapshot) => {
        const r = runPayroll(snapshot);
        if (r.netPaise < 0n) {
          expect(
            r.exceptions.some((e) => e.code === 'NEGATIVE_NET' && e.severity === 'BLOCKER'),
          ).toBe(true);
        }
      }),
      { numRuns: RUNS },
    );
  });
});

describe('the property generator itself', () => {
  it('keeps the November period, the policy and the salary structure fixed', async () => {
    expect(PERIOD.periodStart).toBe('2026-11-01');
    expect(PERIOD.periodEnd).toBe('2026-11-30');
    expect(POLICY.lopDivisor).toBe(30);
    expect(STRUCTURE.components.map((c) => c.code)).toEqual([
      'BASIC',
      'HRA',
      'SPECIAL_ALLOWANCE',
      'CONVEYANCE',
    ]);
  });
});
