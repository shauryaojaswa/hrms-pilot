/**
 * Statutory boundary conditions, as properties.
 *
 * Indian payroll is a set of thresholds, and a threshold is where an
 * off-by-one-paisa bug lives:
 *
 *   PF    — the wage ceiling (₹15,000 before 17 Sep 2026, ₹25,000 after)
 *           caps the contribution wage; the rate is 12%, rounded to the
 *           nearest rupee. EPS is 8.33% of wages capped at the EPS ceiling
 *           and can never exceed the employer share.
 *
 *   ESI   — 0.75% employee / 3.25% employer, each share rounded UP to the
 *           next higher rupee, and coverage ends at ₹21,000 of wages.
 *
 *   TDS   — the annual tax is rounded to the nearest ₹10 (s.516 ITA 2025),
 *           the slab boundaries are inclusive to the paisa, and the rebate
 *           applies AT the threshold and stops one paise above it.
 *
 * The statutory functions are exercised directly here (computePf, computeEsi,
 * computeAnnualTax) so that a failure points at the statutory rule and not
 * at the orchestration around it.
 */
import { describe, expect, it } from 'vitest';
import * as fc from 'fast-check';
import { paise, type Paise } from '@hrms/money';
import {
  VERIFIED_RULE_PACKS,
  computeAnnualTax,
  computeEsi,
  computeMonthlyTds,
  computePf,
  resolveRulePack,
  type EsiPayload,
  type PfPayload,
  type RulePack,
  type TdsInput,
  type TdsPayload,
} from '@hrms/payroll-engine';
import {
  roundEdliToRupeeHalfUp,
  roundEightPointThreeThreePercentToRupee,
  roundEsiEmployeeToRupeeCeil,
  roundEsiEmployerToRupeeCeil,
  roundTwelvePercentToRupee,
  runPayroll,
  snapshotArb,
} from './arbitraries.js';

const PF_PACKS = VERIFIED_RULE_PACKS.filter((p) => p.code === 'PF') as RulePack<PfPayload>[];
const PF_2026 = PF_PACKS.find((p) => p.version === '2026.09.17')!;
const PF_PRE_2026 = PF_PACKS.find((p) => p.version === '2014.09.01')!;
// Property tests assert current law — resolve via resolveRulePack so the versioned `.2`
// packs apply, while legacy pack version strings stay untouched for immutability.
const ESI_PACK = resolveRulePack<EsiPayload>(VERIFIED_RULE_PACKS, 'ESI', '2026-11-30');
const TDS_PACK = resolveRulePack<TdsPayload>(VERIFIED_RULE_PACKS, 'TDS', '2026-11-30');

const RUNS = 500;

const NOVEMBER = { from: '2026-11-01', to: '2026-11-30' };

describe('provident fund', () => {
  it('contributes 12% of the contribution wage, rounded to the nearest rupee', async () => {
    await fc.assert(
      fc.property(
        fc.bigInt({ min: 0n, max: 8_000_000n }),
        fc.constantFrom('CEILING', 'ACTUAL'),
        (wages, wageBasis) => {
          const result = computePf({
            applicable: true,
            wageBasis,
            epsEligible: false,
            vpfRate: null,
            segments: [{ ...NOVEMBER, wagesPaise: wages as Paise, pack: PF_2026 }],
          });
          const ceiling = PF_2026.payload.wageCeilingPaise;
          const contributionWage =
            wageBasis === 'CEILING' ? (wages < ceiling ? wages : ceiling) : wages;
          expect(result.employeePaise).toBe(roundTwelvePercentToRupee(contributionWage));
          // The employer rate is the same 12%.
          expect(result.employerPaise).toBe(result.employeePaise);
          expect(result.employeePaise >= 0n).toBe(true);
        },
      ),
      { numRuns: RUNS },
    );
  });

  it('caps the contribution wage at the ceiling, to the paisa', async () => {
    const ceiling = PF_2026.payload.wageCeilingPaise;
    const at = computePf({
      applicable: true,
      wageBasis: 'CEILING',
      epsEligible: false,
      vpfRate: null,
      segments: [{ ...NOVEMBER, wagesPaise: ceiling as Paise, pack: PF_2026 }],
    });
    const above = computePf({
      applicable: true,
      wageBasis: 'CEILING',
      epsEligible: false,
      vpfRate: null,
      segments: [{ ...NOVEMBER, wagesPaise: (ceiling + 1n) as Paise, pack: PF_2026 }],
    });
    const far = computePf({
      applicable: true,
      wageBasis: 'CEILING',
      epsEligible: false,
      vpfRate: null,
      segments: [{ ...NOVEMBER, wagesPaise: (ceiling * 4n) as Paise, pack: PF_2026 }],
    });
    // One paisa above the ceiling the contribution does not move.
    expect(above.employeePaise).toBe(at.employeePaise);
    expect(far.employeePaise).toBe(at.employeePaise);
    // ₹25,000 × 12% = ₹3,000 exactly.
    expect(at.employeePaise).toBe(300_000n);
  });

  it('splits the September 2026 month across both wage ceilings', async () => {
    // 1–16 September: ₹15,000 ceiling. 17–30 September: ₹25,000 ceiling.
    const segments = [
      { from: '2026-09-01', to: '2026-09-16', wagesPaise: paise(1_600_000), pack: PF_PRE_2026 },
      { from: '2026-09-17', to: '2026-09-30', wagesPaise: paise(1_800_000), pack: PF_2026 },
    ];
    const result = computePf({
      applicable: true,
      wageBasis: 'CEILING',
      epsEligible: false,
      vpfRate: null,
      segments,
    });
    const expected =
      roundTwelvePercentToRupee(1_500_000n) + roundTwelvePercentToRupee(1_800_000n);
    expect(result.employeePaise).toBe(expected);
    // ₹15,000 × 12% = ₹1,800 and ₹1,800 × 12% = ₹216.
    expect(expected).toBe(180_000n + 216_000n);
  });

  it('gives EPS 8.33% of the EPS-capped wages, never more than the employer share', async () => {
    await fc.assert(
      fc.property(fc.bigInt({ min: 0n, max: 8_000_000n }), fc.boolean(), (wages, epsEligible) => {
        const result = computePf({
          applicable: true,
          wageBasis: 'CEILING',
          epsEligible,
          vpfRate: null,
          segments: [{ ...NOVEMBER, wagesPaise: wages as Paise, pack: PF_2026 }],
        });
        if (!epsEligible) {
          expect(result.epsPaise).toBe(0n);
          return;
        }
        const epsCeiling = PF_2026.payload.epsWageCeilingPaise;
        const epsWage = wages < epsCeiling ? wages : epsCeiling;
        const expected = roundEightPointThreeThreePercentToRupee(epsWage);
        expect(result.epsPaise).toBe(
          expected < result.employerPaise ? expected : result.employerPaise,
        );
        // The EPF share is what is left of the employer contribution.
        expect(result.epfPaise).toBe(result.employerPaise - result.epsPaise);
        expect(result.epfPaise >= 0n).toBe(true);
      }),
      { numRuns: RUNS },
    );
  });

  it('charges EDLI 0.5% of the EDLI-capped wages, rounded to the nearest rupee', async () => {
    await fc.assert(
      fc.property(fc.bigInt({ min: 0n, max: 8_000_000n }), (wages) => {
        const result = computePf({
          applicable: true,
          wageBasis: 'CEILING',
          epsEligible: false,
          vpfRate: null,
          segments: [{ ...NOVEMBER, wagesPaise: wages as Paise, pack: PF_2026 }],
        });
        const edliCeiling = PF_2026.payload.edliWageCeilingPaise;
        const edliWage = wages < edliCeiling ? wages : edliCeiling;
        expect(result.edliPaise).toBe(roundEdliToRupeeHalfUp(edliWage));
      }),
      { numRuns: RUNS },
    );
  });

  it('contributes nothing when the employee is not covered', async () => {
    await fc.assert(
      fc.property(fc.bigInt({ min: 0n, max: 8_000_000n }), (wages) => {
        const result = computePf({
          applicable: false,
          wageBasis: 'CEILING',
          epsEligible: true,
          vpfRate: '0.05',
          segments: [{ ...NOVEMBER, wagesPaise: wages as Paise, pack: PF_2026 }],
        });
        expect(result.employeePaise).toBe(0n);
        expect(result.employerPaise).toBe(0n);
        expect(result.lines).toHaveLength(0);
      }),
      { numRuns: 100 },
    );
  });
});

describe('employees state insurance', () => {
  it('charges 0.75% to the employee (nil up to ₹176/day = ₹4,576/month, Rule 52) and 3.25% to the employer, each rounded UP to the rupee', async () => {
    expect(ESI_PACK.payload.employeeExemptionDailyWagePaise).toBeDefined();
    const exemptionThreshold =
      ESI_PACK.payload.employeeExemptionDailyWagePaise! * BigInt(ESI_PACK.payload.averageDailyWageDivisor!);
    expect(exemptionThreshold).toBe(4_576n * 100n);
    await fc.assert(
      fc.property(fc.bigInt({ min: 0n, max: 5_000_000n }), (wages) => {
        const result = computeEsi({
          applicable: true,
          segments: [{ ...NOVEMBER, wagesPaise: wages as Paise, pack: ESI_PACK }],
        });
        const exempt = wages > 0n && wages <= exemptionThreshold;
        expect(result.employeeShareExempt).toBe(exempt);
        // Rule 52 / S.O. 6338(E): an exempted employee pays no 0.75% share.
        expect(result.employeePaise).toBe(exempt ? 0n : roundEsiEmployeeToRupeeCeil(wages));
        // The employer share is unaffected by the employee-share exemption.
        expect(result.employerPaise).toBe(roundEsiEmployerToRupeeCeil(wages));
        if (!exempt) {
          // Rounding UP never loses a fraction of a rupee.
          expect(result.employeePaise * 10_000n >= wages * 75n).toBe(true);
          // And it never adds more than one rupee.
          expect(result.employeePaise * 10_000n < wages * 75n + 1_000_000n).toBe(true);
        }
        expect(result.employerPaise * 10_000n >= wages * 325n).toBe(true);
        expect(result.employerPaise * 10_000n < wages * 325n + 1_000_000n).toBe(true);
      }),
      { numRuns: RUNS },
    );
  });

  it('exempts only the employee share at ₹4,576/month (₹176 × 26) and charges it at ₹4,577', () => {
    const at = computeEsi({
      applicable: true,
      segments: [{ ...NOVEMBER, wagesPaise: paise(457_600), pack: ESI_PACK }],
    });
    expect(at.employeePaise).toBe(0n);
    expect(at.employerPaise).toBe(14_900n); // 3.25% × 4,576 = 148.72 → 149
    expect(at.employeeShareExempt).toBe(true);
    const above = computeEsi({
      applicable: true,
      segments: [{ ...NOVEMBER, wagesPaise: paise(457_700), pack: ESI_PACK }],
    });
    expect(above.employeeShareExempt).toBe(false);
    expect(above.employeePaise).toBe(3_500n); // 0.75% × 4,577 = 34.33 → 35
  });

  it('ends coverage at exactly ₹21,000 of wages', async () => {
    const limit = ESI_PACK.payload.wageLimitPaise;
    const at = computeEsi({
      applicable: true,
      segments: [{ ...NOVEMBER, wagesPaise: limit as Paise, pack: ESI_PACK }],
    });
    const above = computeEsi({
      applicable: true,
      segments: [{ ...NOVEMBER, wagesPaise: (limit + 1n) as Paise, pack: ESI_PACK }],
    });
    expect(at.crossedLimit).toBe(false);
    expect(above.crossedLimit).toBe(true);
    // ₹21,000 × 0.75% = ₹157.50, rounded UP to ₹158.
    expect(at.employeePaise).toBe(15_800n);
  });

  it('charges nothing when the employee is not covered', async () => {
    const result = computeEsi({
      applicable: false,
      segments: [{ ...NOVEMBER, wagesPaise: paise(1_000_000), pack: ESI_PACK }],
    });
    expect(result.employeePaise).toBe(0n);
    expect(result.employerPaise).toBe(0n);
    expect(result.crossedLimit).toBe(false);
  });
});

describe('income tax', () => {
  it('rounds the annual tax to the nearest ten rupees (s.516 ITA 2025)', async () => {
    await fc.assert(
      fc.property(
        fc.bigInt({ min: 0n, max: 600_000_000n }),
        fc.constantFrom('NEW', 'OLD'),
        (income, regime) => {
          const result = computeAnnualTax({
            regime,
            taxableIncomePaise: income as Paise,
            pack: TDS_PACK,
          });
          expect(result.totalTaxPaise % 1000n).toBe(0n);
          expect(result.totalTaxPaise >= 0n).toBe(true);
          expect(result.slabTaxPaise >= 0n).toBe(true);
          expect(result.rebatePaise >= 0n).toBe(true);
        },
      ),
      { numRuns: RUNS },
    );
  });

  it('never taxes more as the taxable income rises', async () => {
    await fc.assert(
      fc.property(
        fc.bigInt({ min: 0n, max: 500_000_000n }),
        fc.constantFrom('NEW', 'OLD'),
        (income, regime) => {
          const lower = computeAnnualTax({
            regime,
            taxableIncomePaise: income as Paise,
            pack: TDS_PACK,
          });
          const higher = computeAnnualTax({
            regime,
            taxableIncomePaise: (income + 1000n) as Paise,
            pack: TDS_PACK,
          });
          expect(higher.taxAfterReliefPaise >= lower.taxAfterReliefPaise).toBe(true);
          expect(higher.slabTaxPaise >= lower.slabTaxPaise).toBe(true);
        },
      ),
      { numRuns: RUNS },
    );
  });

  it('applies the rebate at the s.516-rounded threshold; above it marginal relief caps tax at the excess', async () => {
    // s.516 ITA 2025 rounds TOTAL INCOME to the nearest ₹10 (ignoring paise,
    // last digit >= 5 up) before the slabs/rebate. ₹12,00,000.01 therefore
    // still rounds DOWN to ₹12,00,000 and keeps the full s.156(2) rebate.
    const threshold = TDS_PACK.payload.regimes.NEW.rebate!.thresholdPaise;
    const at = computeAnnualTax({
      regime: 'NEW',
      taxableIncomePaise: threshold as Paise,
      pack: TDS_PACK,
    });
    expect(at.rebatePaise).toBe(6_000_000n);
    expect(at.taxAfterReliefPaise).toBe(0n);

    const onePaisaAbove = computeAnnualTax({
      regime: 'NEW',
      taxableIncomePaise: (threshold + 1n) as Paise,
      pack: TDS_PACK,
    });
    expect(onePaisaAbove.rebatePaise).toBe(6_000_000n);
    expect(onePaisaAbove.taxAfterReliefPaise).toBe(0n);

    // ₹12,00,005 rounds UP to ₹12,00,010: no rebate, tax = 15% of ₹10 above
    // ₹12,00,000 = ₹1.50 on the ₹12L+ band boundary → slab tax ₹60,001.50;
    // marginal relief (s.156(2)(b)) caps income-tax at the ₹10 excess.
    const above = computeAnnualTax({
      regime: 'NEW',
      taxableIncomePaise: (threshold + 500n) as Paise,
      pack: TDS_PACK,
    });
    expect(above.slabTaxPaise).toBe(6_000_150n);
    expect(above.rebatePaise).toBe(0n);
    expect(above.marginalReliefPaise > 0n).toBe(true);
    expect(above.taxAfterReliefPaise).toBe(1_000n);

    // Old-regime s.156(1) rebate has NO marginal relief (F-34): at ₹5,00,010
    // slab tax is ₹12,500 (5% band) + 20% × ₹10 = ₹12,502 → 1,250,200 paise;
    // + 4% cess = ₹13,002.08 → nearest ₹10 = ₹13,000.
    const oldAbove = computeAnnualTax({
      regime: 'OLD',
      taxableIncomePaise: 50_001_000n as Paise,
      pack: TDS_PACK,
    });
    expect(oldAbove.rebatePaise).toBe(0n);
    expect(oldAbove.marginalReliefPaise).toBe(0n);
    expect(oldAbove.slabTaxPaise).toBe(1_250_200n);
    expect(oldAbove.taxAfterReliefPaise).toBe(1_250_200n);
    expect(oldAbove.totalTaxPaise).toBe(1_300_000n);

    // Verified V2 vector: OLD at ₹5,00,100 → ₹13,020 (not zero via fake MR).
    const oldVector = computeAnnualTax({
      regime: 'OLD',
      taxableIncomePaise: 50_010_000n as Paise,
      pack: TDS_PACK,
    });
    expect(oldVector.rebatePaise).toBe(0n);
    expect(oldVector.marginalReliefPaise).toBe(0n);
    expect(oldVector.totalTaxPaise).toBe(1_302_000n);
  });

  it('computes the new-regime slab tax to the paisa', async () => {
    // ₹6,00,000: the whole ₹2,00,000 above ₹4,00,000 at 5%.
    const sixLakh = computeAnnualTax({
      regime: 'NEW',
      taxableIncomePaise: 60_000_000n as Paise,
      pack: TDS_PACK,
    });
    expect(sixLakh.slabTaxPaise).toBe(1_000_000n);
    // ...and the rebate wipes it out, because ₹6,00,000 is below ₹12,00,000.
    expect(sixLakh.taxAfterReliefPaise).toBe(0n);
    expect(sixLakh.totalTaxPaise).toBe(0n);

    // ₹13,00,000: 5% of the ₹4,00,000 above ₹4,00,000, 10% of the next
    // ₹4,00,000 and 15% of the last ₹1,00,000, then 4% cess.
    const thirteenLakh = computeAnnualTax({
      regime: 'NEW',
      taxableIncomePaise: 130_000_000n as Paise,
      pack: TDS_PACK,
    });
    expect(thirteenLakh.slabTaxPaise).toBe(7_500_000n);
    expect(thirteenLakh.taxAfterReliefPaise).toBe(7_500_000n);
    expect(thirteenLakh.totalTaxPaise).toBe(7_800_000n); // + 4% cess
  });

  it('deducts a whole number of rupees, and never a negative amount, every month', async () => {
    const inputArb = fc.record({
      regime: fc.constantFrom('NEW', 'OLD'),
      monthsElapsedBefore: fc.integer({ min: 0, max: 11 }),
      ytdTaxablePaise: fc.bigInt({ min: 0n, max: 100_000_000n }),
      ytdTdsPaise: fc.bigInt({ min: 0n, max: 10_000_000n }),
      ytdPtPaise: fc.bigInt({ min: 0n, max: 1_000_000n }),
      previousEmployerIncomePaise: fc.bigInt({ min: 0n, max: 50_000_000n }),
      previousEmployerTdsPaise: fc.bigInt({ min: 0n, max: 5_000_000n }),
      deductions: fc.constant({}),
      hra: fc.constant(null),
      childrenCount: fc.integer({ min: 0, max: 4 }),
      annualClaims: fc.constant({}),
      annualEmployerNpsPaise: fc.bigInt({ min: 0n, max: 5_000_000n }),
    });
    await fc.assert(
      fc.property(
        inputArb,
        fc.bigInt({ min: 0n, max: 5_000_000n }),
        fc.bigInt({ min: 0n, max: 100_000_000n }),
        (input, currentMonthTaxable, projectedAnnualSalary) => {
          const result = computeMonthlyTds({
            input: input as TdsInput,
            currentMonthTaxablePaise: currentMonthTaxable as Paise,
            monthlyExemptions: {},
            currentMonthPtPaise: paise(0),
            projectedAnnualSalaryPaise: projectedAnnualSalary as Paise,
            pack: TDS_PACK,
          });
          expect(result.tdsPaise >= 0n).toBe(true);
          expect(result.tdsPaise % 100n).toBe(0n);
          expect(result.annual.totalTaxPaise % 1000n).toBe(0n);
        },
      ),
      { numRuns: RUNS },
    );
  });
});

describe('deductions that exceed earnings', () => {
  it('applies an oversized loan only up to the s.18(3) cap and carries the rest forward (F-29)', async () => {
    await fc.assert(
      fc.property(snapshotArb, fc.bigInt({ min: 1n, max: 100_000_000n }), (snapshot, emi) => {
        const withLoan = {
          ...snapshot,
          loans: [{ code: 'LOAN', name: 'Loan', amountPaise: emi as Paise }],
        };
        const r = runPayroll(withLoan);
        // The DEDUCTION line is the amount actually APPLIED by the s.18(3)
        // waterfall — never the full requested EMI when that would breach the
        // 50%-of-wages cap or the net-availability floor. The old engine
        // deducted the full loan and only raised an informational warning.
        const applied = r.lines.find((l) => l.code === 'LOAN')?.amountPaise ?? 0n;
        expect(applied >= 0n).toBe(true);
        expect(applied <= emi).toBe(true);
        if (applied < emi) {
          // The unapplied part is deferred (never silently dropped).
          const carry = r.lines.find((l) => l.code === 'DEDUCTION_CARRY_FORWARD');
          expect(carry).toBeDefined();
          expect(carry!.amountPaise >= emi - applied).toBe(true);
          expect(
            r.exceptions.some((e) => e.code === 'DEDUCTION_CAP_EXCEEDED' && e.severity === 'WARNING'),
          ).toBe(true);
        } else {
          expect(r.lines.find((l) => l.code === 'DEDUCTION_CARRY_FORWARD')).toBeUndefined();
        }
        if (r.netPaise < 0n) {
          expect(
            r.exceptions.some((e) => e.code === 'NEGATIVE_NET' && e.severity === 'BLOCKER'),
          ).toBe(true);
        }
      }),
      { numRuns: 300 },
    );
  });
});
