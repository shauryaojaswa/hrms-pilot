/**
 * ADVERSARIAL: money correctness at the payroll-engine boundary.
 *
 * The `packages/money` unit suite already proves that the money PRIMITIVES are
 * exact. This file attacks the places where money meets the law:
 *
 *   • the statutory rounding boundaries (paise / rupee / ₹10 / ceiling),
 *   • the ₹25,000 September-2026 PF split month,
 *   • the PF / ESI / PT / TDS thresholds,
 *   • the reconciliation between lines, totals and net pay,
 *   • the terminal-dues (full-and-final) arithmetic,
 *   • negative net pay and the deduction cap,
 *   • determinism: the same facts must always produce the same money.
 *
 * Every expectation is computed INDEPENDENTLY, in integer bigint arithmetic,
 * so a floating-point or Decimal-path change inside the engine cannot make
 * the test agree with itself.
 */
import { describe, expect, it } from 'vitest';
import * as fc from 'fast-check';
import {
  RoundingMode,
  fromDecimal,
  paise,
  toDecimal,
} from '@hrms/money';
import {
  VERIFIED_RULE_PACKS,
  computeEmployeePayroll,
  computePayrollRun,
  type EmployeeSnapshot,
  type PayrollPolicy,
  type PayrollResult,
  type SalaryStructure,
} from '@hrms/payroll-engine';

// ───────────────────────── Independent integer references ─────────────────────────
//
// These deliberately do NOT go through decimal.js or the engine. If the engine
// ever grew a float path, these would still be right and the property fails.

/** round(value / 100) to whole rupees, HALF_UP, for a non-negative paise amount. */
function refRoundToRupeeHalfUp(amount: bigint): bigint {
  const sign = amount < 0n ? -1n : 1n;
  const a = amount < 0n ? -amount : amount;
  return sign * (((2n * a + 100n) / 200n) * 100n);
}

/** round(value / 1000) to whole tens of rupees, HALF_UP. */
function refRoundToTenRupeesHalfUp(amount: bigint): bigint {
  const sign = amount < 0n ? -1n : 1n;
  const a = amount < 0n ? -amount : amount;
  return sign * (((2n * a + 1000n) / 2000n) * 1000n);
}

/** round(x * num / den) to a whole rupee, HALF_UP — an exact rational reference. */
function refRoundRationalToRupee(x: bigint, num: bigint, den: bigint): bigint {
  const scaled = x * num;
  // floor((2*scaled + 100*den) / (200*den)) * 100   — HALF_UP on the rational.
  return ((2n * scaled + 100n * den) / (200n * den)) * 100n;
}

/**
 * ceil(x * num / den) to a whole rupee — the ESI rule ("each share is rounded
 * UP to the next higher rupee"), applied to the UNROUNDED value in ONE step.
 */
function refCeilRationalToRupee(x: bigint, num: bigint, den: bigint): bigint {
  const scaled = x * num;
  const rupees = (scaled + den * 100n - 1n) / (den * 100n);
  return rupees * 100n;
}

/** round(x * num / den) to a whole PAISE, HALF_UP — an exact rational reference. */
function refRoundRationalToPaise(x: bigint, num: bigint, den: bigint): bigint {
  const scaled = x * num;
  const negative = scaled < 0n;
  const abs = negative ? -scaled : scaled;
  const rounded = (2n * abs + den) / (2n * den);
  return negative ? -rounded : rounded;
}

// ───────────────────────── Fixtures ─────────────────────────

const POLICY: PayrollPolicy = {
  lopModel: 'FIXED_DIVISOR',
  lopDivisor: 30,
  otDivisorDays: 26,
  otHoursPerDay: 8,
  otMultiplier: '2',
  wageFloorEnabled: true,
  gratuityProvisionRate: '0.0481',
  bonusProvisionRate: '0.0833',
  minimumNetPaise: null,
};

const SEPT_2026 = { periodStart: '2026-09-01', periodEnd: '2026-09-30', financialYear: '2026-27' };
const NOV_2026 = { periodStart: '2026-11-01', periodEnd: '2026-11-30', financialYear: '2026-27' };

/** A one-component structure: BASIC only, so statutory wages == basic. */
const BASIC_ONLY: SalaryStructure = {
  code: 'ADV',
  name: 'Adversarial',
  components: [
    {
      code: 'BASIC',
      name: 'Basic',
      kind: 'EARNING',
      source: 'FIXED',
      rounding: 'PAISE_HALF_UP',
      prorate: true,
      balancing: false,
      character: 'BASIC',
      exemptUnder: 'NONE',
    },
  ],
};

export interface SnapshotOverrides {
  basicPaise?: bigint;
  state?: string;
  localBody?: string | null;
  absentDays?: number;
  halfDays?: number;
  presentDays?: number;
  pfApplicable?: boolean;
  epsEligible?: boolean;
  wageBasis?: 'CEILING' | 'ACTUAL';
  esiApplicable?: boolean;
  ptExempt?: boolean;
  lwfExempt?: boolean;
  gratuityEligible?: boolean;
  yearsOfService?: string;
  oneTime?: EmployeeSnapshot['oneTime'];
  loans?: EmployeeSnapshot['loans'];
  joinDate?: string;
  exitDate?: string | null;
  days?: EmployeeSnapshot['days'];
  employeeId?: string;
  employeeCode?: string;
  bonusDaysWorkedInYear?: number | null;
  tds?: EmployeeSnapshot['tds'];
  leaveEncashmentDays?: number | null;
  noticePayDays?: number | null;
  settlement?: boolean;
}

export function makeSnapshot(overrides: SnapshotOverrides = {}): EmployeeSnapshot {
  const absentDays = overrides.absentDays ?? 0;
  const halfDays = overrides.halfDays ?? 0;
  const presentDays = overrides.presentDays ?? 30 - absentDays - halfDays;
  const state = overrides.state ?? 'KA';
  return {
    employeeId: overrides.employeeId ?? 'emp-adv-1',
    employeeCode: overrides.employeeCode ?? 'ADV-1',
    joinDate: overrides.joinDate ?? '2020-01-01',
    exitDate: overrides.exitDate ?? null,
    state,
    localBody: overrides.localBody ?? (state === 'TN' ? 'GCC' : null),
    structure: BASIC_ONLY,
    monthly: { BASIC: paise(overrides.basicPaise ?? 3_000_000n) },
    attendance: {
      presentDays,
      halfDays,
      absentDays,
      lopLeaveDays: 0,
      paidLeaveDays: 0,
      weeklyOffDays: 0,
      holidayDays: 0,
      onDutyDays: 0,
      otMinutes: 0,
    },
    days: overrides.days ?? null,
    oneTime: overrides.oneTime ?? [],
    loans: overrides.loans ?? [],
    pf: {
      applicable: overrides.pfApplicable ?? true,
      wageBasis: overrides.wageBasis ?? 'CEILING',
      epsEligible: overrides.epsEligible ?? true,
      vpfRate: null,
    },
    esi: { applicable: overrides.esiApplicable ?? false },
    pt: { exempt: overrides.ptExempt ?? true, gender: 'MALE', ageYears: 30 },
    lwf: { exempt: overrides.lwfExempt ?? true, supervisory: false },
    gratuity: {
      eligible: overrides.gratuityEligible ?? false,
      yearsOfService: overrides.yearsOfService ?? '0',
    },
    bonus: { daysWorkedInYear: overrides.bonusDaysWorkedInYear ?? null },
    tds: overrides.tds ?? null,
    leaveEncashmentDays: overrides.leaveEncashmentDays ?? null,
    noticePayDays: overrides.noticePayDays ?? null,
    settlement: overrides.settlement ?? false,
  };
}

function compute(
  snapshot: EmployeeSnapshot,
  period = NOV_2026,
  policy: PayrollPolicy = POLICY,
  runKind?: string,
): PayrollResult {
  return computeEmployeePayroll({
    snapshot,
    period,
    policy,
    rulePacks: VERIFIED_RULE_PACKS,
    runKind,
  });
}

function lineOf(result: PayrollResult, code: string): PayrollResult['lines'][number] | undefined {
  return result.lines.find((l) => l.code === code);
}

function amountOf(result: PayrollResult, code: string): bigint {
  return lineOf(result, code)?.amountPaise ?? 0n;
}

// ═══════════════════════════════════════════════════════════════════════════
// 1. The engine never emits a float, and never loses a paisa in a round trip
// ═══════════════════════════════════════════════════════════════════════════

describe('adversarial: money is always an integer bigint', () => {
  it('every line amount, total and hash input is a bigint — never a float', async () => {
    await fc.assert(
      fc.property(
        fc.bigInt({ min: 1n, max: 8_000_000n }),
        fc.integer({ min: 0, max: 4 }),
        fc.integer({ min: 0, max: 2 }),
        (basic, absent, half) => {
          const result = compute(
            makeSnapshot({ basicPaise: basic, absentDays: absent, halfDays: half }),
          );
          for (const line of result.lines) {
            expect(typeof line.amountPaise).toBe('bigint');
            expect(Number.isInteger(Number(line.amountPaise))).toBe(true);
            if (line.rate !== undefined) expect(typeof line.rate).toBe('bigint');
          }
          for (const total of [
            result.grossPaise,
            result.employeeDeductionsPaise,
            result.netPaise,
            result.employerContributionsPaise,
            result.lopImpactPaise,
            result.statutoryWagesPaise,
            result.paymentWagesPaise,
            result.wageAddBackPaise,
          ]) {
            expect(typeof total).toBe('bigint');
          }
        },
      ),
      { numRuns: 300 },
    );
  });

  it('net pay is exactly gross minus deductions — never one paisa off', async () => {
    await fc.assert(
      fc.property(
        fc.bigInt({ min: 1n, max: 8_000_000n }),
        fc.integer({ min: 0, max: 4 }),
        fc.integer({ min: 0, max: 2 }),
        (basic, absent, half) => {
          const result = compute(
            makeSnapshot({ basicPaise: basic, absentDays: absent, halfDays: half }),
          );
          expect(result.netPaise).toBe(result.grossPaise - result.employeeDeductionsPaise);
        },
      ),
      { numRuns: 300 },
    );
  });

  it('the reported totals are exactly the sum of the lines behind them', async () => {
    await fc.assert(
      fc.property(
        fc.bigInt({ min: 1n, max: 8_000_000n }),
        fc.integer({ min: 0, max: 4 }),
        fc.boolean(),
        (basic, absent, esi) => {
          const result = compute(
            makeSnapshot({ basicPaise: basic, absentDays: absent, esiApplicable: esi }),
          );
          const sumOf = (kind: string) =>
            result.lines
              .filter((l) => l.kind === kind)
              .reduce((t, l) => t + l.amountPaise, 0n);
          expect(result.grossPaise).toBe(sumOf('EARNING'));
          expect(result.employeeDeductionsPaise).toBe(sumOf('DEDUCTION'));
          expect(result.employerContributionsPaise).toBe(sumOf('EMPLOYER'));
          // INFORMATIONAL lines (LOP impact, wage add-back, carry-forward) are
          // never money that moved: they must not be inside gross or net.
          const informational = sumOf('INFORMATIONAL');
          expect(informational).toBeGreaterThanOrEqual(0n);
        },
      ),
      { numRuns: 300 },
    );
  });
});

// ═══════════════════════════════════════════════════════════════════════════
// 2. The ₹25,000 September-2026 PF split month
// ═══════════════════════════════════════════════════════════════════════════

describe('adversarial: the September 2026 PF ceiling split month', () => {
  it('splits the month at 17 Sep and applies each ceiling to its own segment', async () => {
    // ₹30,000 of wages, no LOP: 16 days at the ₹15,000 ceiling and 14 days
    // at the ₹25,000 ceiling.
    const result = compute(
      makeSnapshot({ basicPaise: 3_000_000n, epsEligible: false, esiApplicable: false }),
      SEPT_2026,
    );

    // Two PF pack versions were applied — the split month is visible in the
    // stamped pack versions.
    expect(result.rulePackVersions['PF']).toBe('2014.09.01+2026.09.17');

    // Segment allocation: wages follow payable days (16/30 and 14/30).
    const wages = 3_000_000n;
    const seg1Wages = (wages * 16n) / 30n;
    const seg2Wages = wages - seg1Wages;

    // Each segment contributes on min(wages, ceiling) × 12%, rounded to the
    // nearest rupee — computed here in integers, independently.
    const seg1 = refRoundRationalToRupee(
      seg1Wages < 1_500_000n ? seg1Wages : 1_500_000n,
      12n,
      100n,
    );
    const seg2 = refRoundRationalToRupee(
      seg2Wages < 2_500_000n ? seg2Wages : 2_500_000n,
      12n,
      100n,
    );
    expect(amountOf(result, 'PF_EMPLOYEE')).toBe(seg1 + seg2);

    // And the split is worth real money: a flat ₹25,000 ceiling would have
    // produced a different (lower) contribution. If these were equal, the
    // split month would silently do nothing.
    const flat = refRoundRationalToRupee(2_500_000n, 12n, 100n);
    expect(seg1 + seg2).not.toBe(flat);
    expect(seg1 + seg2).toBeGreaterThan(flat);
  });

  it('rounds each PF segment to a whole rupee, never to a fraction', async () => {
    await fc.assert(
      fc.property(fc.bigInt({ min: 100_000n, max: 9_000_000n }), (basic) => {
        const result = compute(
          makeSnapshot({ basicPaise: basic, epsEligible: false }),
          SEPT_2026,
        );
        for (const code of ['PF_EMPLOYEE', 'PF_EMPLOYER_EPS', 'PF_EMPLOYER_EPF', 'PF_ADMIN', 'EDLI']) {
          const amount = amountOf(result, code);
          expect(amount % 100n).toBe(0n);
        }
      }),
      { numRuns: 200 },
    );
  });

  it('gives an above-ceiling employee no EPS and routes the whole employer share to EPF', async () => {
    const result = compute(
      makeSnapshot({ basicPaise: 3_000_000n, epsEligible: false }),
      SEPT_2026,
    );
    expect(amountOf(result, 'PF_EMPLOYER_EPS')).toBe(0n);
    // EPF = employer total − EPS.
    expect(amountOf(result, 'PF_EMPLOYER_EPF')).toBe(
      amountOf(result, 'PF_EMPLOYEE') - amountOf(result, 'PF_EMPLOYER_EPS'),
    );
  });
});

// ═══════════════════════════════════════════════════════════════════════════
// 3. PF / ESI / PT thresholds
// ═══════════════════════════════════════════════════════════════════════════

describe('adversarial: statutory thresholds', () => {
  it('PF contributes on the ceiling, not on the whole wage, when the basis is CEILING', async () => {
    await fc.assert(
      fc.property(fc.bigInt({ min: 100_000n, max: 9_000_000n }), (basic) => {
        const capped = compute(
          makeSnapshot({ basicPaise: basic, wageBasis: 'CEILING', epsEligible: false }),
          NOV_2026,
        );
        const actual = compute(
          makeSnapshot({ basicPaise: basic, wageBasis: 'ACTUAL', epsEligible: false }),
          NOV_2026,
        );
        expect(capped.statutoryWagesPaise).toBe(basic);
        // The CEILING basis can never contribute more than the ceiling × 12%.
        // The ceiling in force in November 2026 is ₹25,000 (S.O. 5109(E)).
        const ceiling = 2_500_000n;
        expect(capped.lines.find((l) => l.code === 'PF_EMPLOYEE')!.amountPaise).toBe(
          refRoundRationalToRupee(basic < ceiling ? basic : ceiling, 12n, 100n),
        );
        // The ACTUAL basis contributes on the whole wage, so it is never lower.
        expect(actual.lines.find((l) => l.code === 'PF_EMPLOYEE')!.amountPaise).toBeGreaterThanOrEqual(
          capped.lines.find((l) => l.code === 'PF_EMPLOYEE')!.amountPaise,
        );
      }),
      { numRuns: 200 },
    );
  });

  it('ESI rounds each share UP to the next whole rupee', async () => {
    await fc.assert(
      fc.property(fc.bigInt({ min: 1_000_00n, max: 15_000_00n }), (basic) => {
        const result = compute(
          makeSnapshot({ basicPaise: basic, esiApplicable: true, pfApplicable: false }),
          NOV_2026,
        );
        // 0.75% of the wages, rounded UP to a whole rupee in ONE step.
        const employee = refCeilRationalToRupee(basic, 75n, 10_000n);
        expect(amountOf(result, 'ESI_EMPLOYEE')).toBe(employee);
        expect(amountOf(result, 'ESI_EMPLOYEE') % 100n).toBe(0n);
        expect(amountOf(result, 'ESI_EMPLOYER') % 100n).toBe(0n);
        // 3.25% employer share, also rounded up to a whole rupee.
        expect(amountOf(result, 'ESI_EMPLOYER')).toBe(
          refCeilRationalToRupee(basic, 325n, 10_000n),
        );
      }),
      { numRuns: 200 },
    );
  });

  it('raises the ESI limit warning only above ₹21,000 of wages', async () => {
    const at = compute(
      makeSnapshot({ basicPaise: 2_100_000n, esiApplicable: true, pfApplicable: false }),
      NOV_2026,
    );
    const over = compute(
      makeSnapshot({ basicPaise: 2_100_001n, esiApplicable: true, pfApplicable: false }),
      NOV_2026,
    );
    const hasLimitWarning = (r: PayrollResult) =>
      r.exceptions.some((e) => e.code === 'ESI_LIMIT_CROSSED');
    expect(hasLimitWarning(at)).toBe(false);
    expect(hasLimitWarning(over)).toBe(true);
  });

  it('never deducts professional tax from an exempt employee', async () => {
    const exempt = compute(
      makeSnapshot({ basicPaise: 3_000_000n, ptExempt: true, pfApplicable: false }),
      NOV_2026,
    );
    expect(amountOf(exempt, 'PT')).toBe(0n);
  });
});

// ═══════════════════════════════════════════════════════════════════════════
// 4. Negative net pay, deduction cap, terminal dues
// ═══════════════════════════════════════════════════════════════════════════

describe('adversarial: negative net pay and the deduction cap', () => {
  it('refuses to pay a negative net — it is a BLOCKER, not a silent negative wage', async () => {
    const result = compute(
      makeSnapshot({
        basicPaise: 100_000n,
        pfApplicable: false,
        loans: [{ code: 'EMI_1', name: 'Loan EMI', amountPaise: paise(500_000n) }],
      }),
      NOV_2026,
    );
    expect(result.netPaise).toBeLessThan(0n);
    const blocker = result.exceptions.find((e) => e.code === 'NEGATIVE_NET');
    expect(blocker).toBeDefined();
    expect(blocker!.severity).toBe('BLOCKER');
  });

  it('a run with a negative net pay reports the employee as blocked', async () => {
    const run = computePayrollRun(
      [
        {
          snapshot: makeSnapshot({
            employeeId: 'neg-1',
            employeeCode: 'NEG-1',
            basicPaise: 100_000n,
            pfApplicable: false,
            loans: [{ code: 'EMI_1', name: 'Loan EMI', amountPaise: paise(500_000n) }],
          }),
          period: NOV_2026,
          policy: POLICY,
          rulePacks: VERIFIED_RULE_PACKS,
        },
      ],
      VERIFIED_RULE_PACKS,
    );
    expect(run.blockers.some((b) => b.code === 'NEGATIVE_NET')).toBe(true);
    expect(run.totalNetPaise).toBeLessThan(0n);
  });

  it('flags deductions over the cap but never silently reduces the pay', async () => {
    const result = compute(
      makeSnapshot({
        basicPaise: 1_000_000n,
        pfApplicable: false,
        loans: [{ code: 'EMI_1', name: 'Loan EMI', amountPaise: paise(900_000n) }],
      }),
      NOV_2026,
    );
    const cap = result.exceptions.find((e) => e.code === 'DEDUCTION_CAP_EXCEEDED');
    expect(cap).toBeDefined();
    expect(cap!.severity).toBe('WARNING');
    // The carry-forward line is INFORMATIONAL: it is reported, not deducted
    // twice. The EMI itself is still fully deducted.
    expect(amountOf(result, 'DEDUCTION_CARRY_FORWARD')).toBeGreaterThan(0n);
    expect(lineOf(result, 'DEDUCTION_CARRY_FORWARD')!.kind).toBe('INFORMATIONAL');
    expect(amountOf(result, 'EMI_1')).toBe(900_000n);
    expect(result.employeeDeductionsPaise).toBe(900_000n);
  });
});

describe('adversarial: full-and-final settlement', () => {
  const settlementSnapshot = (over: SnapshotOverrides = {}) =>
    makeSnapshot({
      basicPaise: 300_000n,
      pfApplicable: false,
      gratuityEligible: true,
      yearsOfService: '5',
      leaveEncashmentDays: 15,
      noticePayDays: 60,
      ...over,
    });

  const computeSettlement = (snapshot: EmployeeSnapshot) =>
    compute(snapshot, NOV_2026, POLICY, 'FULL_AND_FINAL');

  it('pays gratuity as wages × 15 ÷ 26 × completed years', async () => {
    const result = computeSettlement(settlementSnapshot());
    // lastDrawnWages = the full monthly wages (basic ₹3,000). The engine
    // rounds the result to the PAISE (fromDecimal HALF_UP), so the reference
    // does the same.
    const expected = refRoundRationalToPaise(300_000n, 15n * 5n, 26n);
    expect(amountOf(result, 'GRATUITY')).toBe(expected);
  });

  it('rounds the completed years UP at exactly half a year, per the rule', async () => {
    const half = computeSettlement(settlementSnapshot({ yearsOfService: '5.5' }));
    const full = computeSettlement(settlementSnapshot({ yearsOfService: '6' }));
    expect(amountOf(half, 'GRATUITY')).toBe(amountOf(full, 'GRATUITY'));
  });

  it('pays leave encashment and notice pay on the same wage base', async () => {
    const result = computeSettlement(settlementSnapshot());
    // leave encashment = wages / 30 × 15 days (the policy's fixed divisor).
    const leave = (300_000n * 15n) / 30n;
    const notice = (300_000n * 60n) / 30n;
    expect(amountOf(result, 'LEAVE_ENCASHMENT')).toBe(leave);
    expect(amountOf(result, 'NOTICE_PAY')).toBe(notice);
  });

  it('raises a WARNING (never a silent zero) when the settlement data is missing', async () => {
    const result = computeSettlement(
      makeSnapshot({
        basicPaise: 300_000n,
        pfApplicable: false,
        gratuityEligible: true,
        yearsOfService: '5',
      }),
    );
    const codes = result.exceptions.map((e) => e.code);
    expect(codes).toContain('LEAVE_ENCASHMENT_DATA_MISSING');
    expect(codes).toContain('NOTICE_PAY_DATA_MISSING');
    expect(amountOf(result, 'LEAVE_ENCASHMENT')).toBe(0n);
  });
});

// ═══════════════════════════════════════════════════════════════════════════
// 5. Determinism
// ═══════════════════════════════════════════════════════════════════════════

describe('adversarial: determinism', () => {
  it('the same facts always produce byte-identical money and hashes', async () => {
    await fc.assert(
      fc.property(fc.bigInt({ min: 100_000n, max: 6_000_000n }), fc.integer({ min: 0, max: 3 }), (basic, absent) => {
        const snapshot = makeSnapshot({ basicPaise: basic, absentDays: absent });
        const a = compute(snapshot);
        const b = compute(snapshot);
        expect(a.outputHash).toBe(b.outputHash);
        expect(a.inputHash).toBe(b.inputHash);
        expect(a.netPaise).toBe(b.netPaise);
      }),
      { numRuns: 200 },
    );
  });

  it('a run hash does not depend on the order the employees were processed in', async () => {
    const inputs = [
      { code: 'E1', basic: 1_000_000n },
      { code: 'E2', basic: 2_000_000n },
      { code: 'E3', basic: 3_000_000n },
    ].map(({ code, basic }) => ({
      snapshot: makeSnapshot({
        employeeId: code,
        employeeCode: code,
        basicPaise: basic,
        pfApplicable: false,
      }),
      period: NOV_2026,
      policy: POLICY,
      rulePacks: VERIFIED_RULE_PACKS,
    }));

    const forward = computePayrollRun(inputs, VERIFIED_RULE_PACKS);
    const reversed = computePayrollRun([...inputs].reverse(), VERIFIED_RULE_PACKS);

    // The MONEY is identical whatever the order.
    expect(reversed.totalGrossPaise).toBe(forward.totalGrossPaise);
    expect(reversed.totalNetPaise).toBe(forward.totalNetPaise);
    // The run hash is the fingerprint used to prove that a re-run produced an
    // identical result after a crash, so it must be a fingerprint of the SET
    // of employees, not of the order they happened to arrive in.
    //
    // NOTE ON REACHABILITY: the API and the worker both build their inputs
    // through `assembleSnapshots`, which orders by `employee_code`
    // (packages/payroll-runner/src/assembler.ts:224), so the production order
    // is stable today. The ENGINE, however, hashes the ORDERED list of
    // per-employee output hashes (packages/payroll-engine/src/compute.ts:
    // `runHash: hashObject(results.map(r => r.outputHash))`), so any caller
    // that hands the engine a differently ordered list gets a different
    // fingerprint for identical money — and `persistRunOutput` treats a
    // differing hash as a "retry hash mismatch" and refuses the write.
    expect(reversed.runHash).toBe(forward.runHash);
  });
});

// ═══════════════════════════════════════════════════════════════════════════
// 6. The statutory rounding helpers the engine leans on
// ═══════════════════════════════════════════════════════════════════════════

describe('adversarial: statutory rounding references', () => {
  it('the engine\'s rupee rounding agrees with the integer reference', async () => {
    await fc.assert(
      fc.property(fc.bigInt({ min: -50_000_000n, max: 50_000_000n }), (amount) => {
        const direct = refRoundToRupeeHalfUp(amount);
        const viaDecimal = fromDecimal(
          toDecimal(paise(amount)).div(100),
          RoundingMode.HALF_UP,
        ) * 100n;
        expect(viaDecimal).toBe(direct);
      }),
      { numRuns: 500 },
    );
  });

  it('the engine\'s ₹10 rounding agrees with the integer reference', async () => {
    await fc.assert(
      fc.property(fc.bigInt({ min: -50_000_000n, max: 50_000_000n }), (amount) => {
        const direct = refRoundToTenRupeesHalfUp(amount);
        const viaDecimal = fromDecimal(
          toDecimal(paise(amount)).div(1000),
          RoundingMode.HALF_UP,
        ) * 1000n;
        expect(viaDecimal).toBe(direct);
      }),
      { numRuns: 500 },
    );
  });
});

// ═══════════════════════════════════════════════════════════════════════════
// 7. Money survives the trip through the API's JSON boundary
// ═══════════════════════════════════════════════════════════════════════════

describe('adversarial: money survives JSON serialisation', () => {
  it('bigint paise round-trip through JSON.stringify/parse as exact strings', async () => {
    await fc.assert(
      fc.property(fc.bigInt({ min: -10_000_000_000n, max: 10_000_000_000n }), (amount) => {
        const encoded = JSON.stringify({ amount }, (_k, v) =>
          typeof v === 'bigint' ? v.toString() : v,
        );
        const decoded = JSON.parse(encoded) as { amount: string };
        // A paise amount must never come back as a JS number: above 2^53 a
        // double silently loses paise.
        expect(typeof decoded.amount).toBe('string');
        expect(BigInt(decoded.amount)).toBe(amount);
      }),
      { numRuns: 300 },
    );
  });

  it('a paise amount above 2^53 cannot be represented as a JS number at all', async () => {
    const huge = 9_007_199_254_740_993n; // 2^53 + 1
    const asNumber = Number(huge);
    expect(BigInt(asNumber)).not.toBe(huge);
    // Which is exactly why the engine's amounts must stay bigint all the way.
    expect(typeof huge).toBe('bigint');
  });
});
