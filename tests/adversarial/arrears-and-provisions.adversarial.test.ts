/**
 * ADVERSARIAL: arrears and the establishment minimums.
 *
 * Two money questions that the payroll engine answers and that nothing else
 * checks:
 *
 *   1. ARREARS. `diffPayrollResults` compares what was PAID (the locked run)
 *      with what SHOULD have been paid (the recomputation), and
 *      `arrearsToOneTimeEntries` turns the difference into the one-time
 *      entries of the CURRENT open run. The entries must reproduce the net
 *      delta exactly — a negative delta (the employee was OVERPAID) must
 *      recover the money, not pay it again.
 *
 *   2. THE ESTABLISHMENT MINIMUMS. EPF charges at least ₹500 per
 *      establishment per month with contributing members, and several states
 *      levy a minimum employer LWF. Those are employer COSTS: the employer
 *      pays them whether or not the per-employee share reached the minimum.
 *      The run reports the top-up in its own field — but does the run's
 *      employer cost include it?
 */
import { describe, expect, it } from 'vitest';
import {
  VERIFIED_RULE_PACKS,
  arrearsToOneTimeEntries,
  computeEmployeePayroll,
  computePayrollRun,
  diffPayrollResults,
  type EmployeeSnapshot,
  type PayrollPolicy,
  type SalaryStructure,
} from '@hrms/payroll-engine';
import { paise } from '@hrms/money';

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

const PERIOD = { periodStart: '2026-11-01', periodEnd: '2026-11-30', financialYear: '2026-27' };

const STRUCTURE: SalaryStructure = {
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

function snapshot(basicPaise: bigint): EmployeeSnapshot {
  return {
    employeeId: 'adv-arrears-1',
    employeeCode: 'ADV-AR1',
    joinDate: '2020-01-01',
    exitDate: null,
    state: 'KA',
    localBody: null,
    structure: STRUCTURE,
    monthly: { BASIC: paise(basicPaise) },
    attendance: {
      presentDays: 30,
      halfDays: 0,
      absentDays: 0,
      lopLeaveDays: 0,
      paidLeaveDays: 0,
      weeklyOffDays: 0,
      holidayDays: 0,
      onDutyDays: 0,
      otMinutes: 0,
    },
    days: null,
    oneTime: [],
    loans: [],
    pf: { applicable: true, wageBasis: 'CEILING', epsEligible: false, vpfRate: null },
    esi: { applicable: false },
    pt: { exempt: true, gender: 'MALE', ageYears: 30 },
    lwf: { exempt: true, supervisory: false },
    gratuity: { eligible: false, yearsOfService: '0' },
    bonus: { daysWorkedInYear: null },
    tds: null,
  };
}

function compute(basicPaise: bigint) {
  return computeEmployeePayroll({
    snapshot: snapshot(basicPaise),
    period: PERIOD,
    policy: POLICY,
    rulePacks: VERIFIED_RULE_PACKS,
  });
}

describe('adversarial: arrears', () => {
  it('the one-time entries reproduce the net delta of the diff exactly', () => {
    // The employee was PAID ₹3,000 and SHOULD have been paid ₹2,000 — the
    // facts were corrected and the pay went DOWN. The net moves by ₹880: the
    // ₹1,000 of salary less the ₹120 of EPF that is no longer deducted.
    const paid = compute(300_000n);
    const recomputed = compute(200_000n);
    const diff = diffPayrollResults(paid, recomputed);

    expect(diff.netDeltaPaise).toBeLessThan(0n);
    expect(diff.netDeltaPaise).toBe(-88_000n);

    const entries = arrearsToOneTimeEntries(diff, '2026-10');
    // An EARNING delta of −₹1,000 must be recovered, so the entries must
    // together move the net pay by exactly the delta.
    const netOfEntries = entries.reduce(
      (total, entry) =>
        entry.kind === 'EARNING' ? total + entry.amountPaise : total - entry.amountPaise,
      0n,
    );
    expect(netOfEntries).toBe(diff.netDeltaPaise);
  });

  it('a pay INCREASE becomes a positive one-time earning', () => {
    const paid = compute(200_000n);
    const recomputed = compute(300_000n);
    const diff = diffPayrollResults(paid, recomputed);
    const entries = arrearsToOneTimeEntries(diff, '2026-10');
    const netOfEntries = entries.reduce(
      (total, entry) =>
        entry.kind === 'EARNING' ? total + entry.amountPaise : total - entry.amountPaise,
      0n,
    );
    expect(diff.netDeltaPaise).toBe(88_000n);
    expect(netOfEntries).toBe(diff.netDeltaPaise);
  });
});

describe('adversarial: the establishment minimums are an employer cost', () => {
  it('the run\'s employer cost includes the EPF admin establishment minimum', () => {
    const run = computePayrollRun(
      [
        {
          snapshot: snapshot(3_000_000n),
          period: PERIOD,
          policy: POLICY,
          rulePacks: VERIFIED_RULE_PACKS,
        },
      ],
      VERIFIED_RULE_PACKS,
    );

    // The per-employee EPF admin charge on ₹30,000 is ₹125 — below the ₹500
    // establishment minimum, so the establishment owes a top-up.
    expect(run.pfAdminTopUpPaise).toBeGreaterThan(0n);

    // The employer's cost of the payroll must be what it actually has to
    // remit: the per-employee charges PLUS the establishment minimum.
    const employerCharges = run.results.reduce(
      (total, r) => total + r.employerContributionsPaise,
      0n,
    );
    expect(run.totalEmployerPaise).toBe(
      employerCharges + run.pfAdminTopUpPaise + run.lwfEmployerMinTopUpPaise,
    );
  });
});
