import { describe, expect, it } from 'vitest';
import { rupeesToPaise as R } from '@hrms/money';
import {
  VERIFIED_RULE_PACKS,
  computePayrollRun,
  computePayrollRunAsync,
  type ComponentDef,
  type EmployeeSnapshot,
  type PayrollPolicy,
  type SalaryStructure,
} from '@hrms/payroll-engine';

/**
 * The yielding form must be the SAME arithmetic.
 *
 * `computePayrollRunAsync` exists so a preview can hand the event loop back
 * between employees — the noisy-neighbour drill measured a quiet tenant's read
 * p95 at 4.4 s while another tenant previewed, because a hundred-employee
 * preview is a second and a half of straight-line CPU on one thread.
 *
 * The danger in adding it is that the two forms drift. So this test asserts
 * they are IDENTICAL: the same per-employee results, the same totals, the same
 * warnings and blockers, and — the point of the whole design — the same run
 * hash. Determinism is the engine's non-negotiable, and yielding must not
 * touch it.
 */

function component(
  overrides: Partial<ComponentDef> & Pick<ComponentDef, 'code' | 'name'>,
): ComponentDef {
  return {
    kind: 'EARNING',
    source: 'FIXED',
    rounding: 'PAISE_HALF_UP',
    prorate: true,
    balancing: false,
    character: 'BASIC',
    exemptUnder: 'NONE',
    ...overrides,
  } as ComponentDef;
}

const policy: PayrollPolicy = {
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

const period = {
  periodStart: '2026-06-01',
  periodEnd: '2026-06-30',
  financialYear: '2026-27',
};

const structure: SalaryStructure = {
  code: 'STD',
  name: 'Standard',
  components: [
    component({ code: 'BASIC', name: 'Basic', character: 'BASIC' }),
    component({ code: 'SPECIAL_ALLOWANCE', name: 'Special Allowance', character: 'SPECIAL_ALLOWANCE' }),
  ],
};

const attendance = {
  presentDays: 22,
  halfDays: 0,
  absentDays: 0,
  lopLeaveDays: 0,
  paidLeaveDays: 0,
  weeklyOffDays: 8,
  holidayDays: 0,
  onDutyDays: 0,
  otMinutes: 0,
};

function snapshot(overrides: Partial<EmployeeSnapshot> = {}): EmployeeSnapshot {
  return {
    employeeId: 'e1',
    employeeCode: 'E001',
    joinDate: '2020-01-01',
    exitDate: null,
    state: 'MH',
    localBody: null,
    structure,
    monthly: { BASIC: R('15000'), SPECIAL_ALLOWANCE: R('9000') },
    attendance: { ...attendance },
    days: null,
    oneTime: [],
    loans: [],
    pf: { applicable: true, wageBasis: 'CEILING', epsEligible: true, vpfRate: null },
    esi: { applicable: false },
    pt: { exempt: false, gender: 'MALE', ageYears: 30 },
    lwf: { exempt: false, supervisory: false },
    gratuity: { eligible: true, yearsOfService: '5' },
    bonus: { daysWorkedInYear: 240 },
    tds: null,
    ...overrides,
  };
}

function inputsFor(count: number, state = 'MH') {
  return Array.from({ length: count }, (_, i) => ({
    snapshot: snapshot({
      employeeId: `E${i + 1}`,
      employeeCode: `E${i + 1}`,
      state,
      monthly: { BASIC: R(String(15000 + i * 500)), SPECIAL_ALLOWANCE: R('9000') },
    }),
    period,
    policy,
    rulePacks: VERIFIED_RULE_PACKS,
  }));
}

describe('the yielding run is the same arithmetic', () => {
  it('produces identical results, totals and hash for one employee', async () => {
    const inputs = inputsFor(1);
    const sync = computePayrollRun(inputs, VERIFIED_RULE_PACKS);
    const yielding = await computePayrollRunAsync(inputs, VERIFIED_RULE_PACKS);

    expect(yielding.results).toEqual(sync.results);
    expect(yielding.totalGrossPaise).toBe(sync.totalGrossPaise);
    expect(yielding.totalDeductionsPaise).toBe(sync.totalDeductionsPaise);
    expect(yielding.totalNetPaise).toBe(sync.totalNetPaise);
    expect(yielding.totalEmployerPaise).toBe(sync.totalEmployerPaise);
    expect(yielding.runHash).toBe(sync.runHash);
    expect(yielding.warnings).toEqual(sync.warnings);
    expect(yielding.blockers).toEqual(sync.blockers);
  });

  it('produces identical results, totals and hash for a hundred employees', async () => {
    // The case that matters: the preview that used to block the event loop.
    const inputs = inputsFor(100);
    const sync = computePayrollRun(inputs, VERIFIED_RULE_PACKS);
    const yielding = await computePayrollRunAsync(inputs, VERIFIED_RULE_PACKS, { yieldEvery: 5 });

    expect(yielding.results).toHaveLength(100);
    expect(yielding.results.map((r) => r.outputHash)).toEqual(
      sync.results.map((r) => r.outputHash),
    );
    expect(yielding.runHash).toBe(sync.runHash);
    expect(yielding.totalNetPaise).toBe(sync.totalNetPaise);
  });

  it('the establishment minimums are identical too', async () => {
    // The aggregation is shared, so the establishment-level top-ups must match.
    const inputs = inputsFor(3, 'MP');
    const sync = computePayrollRun(inputs, VERIFIED_RULE_PACKS);
    const yielding = await computePayrollRunAsync(inputs, VERIFIED_RULE_PACKS);

    expect(yielding.lwfEstablishmentMinimums).toEqual(sync.lwfEstablishmentMinimums);
    expect(yielding.lwfEmployerMinTopUpPaise).toBe(sync.lwfEmployerMinTopUpPaise);
    expect(yielding.pfAdminTopUpPaise).toBe(sync.pfAdminTopUpPaise);
  });

  it('the yield interval does not change the answer', async () => {
    const inputs = inputsFor(23);
    const sync = computePayrollRun(inputs, VERIFIED_RULE_PACKS);
    for (const yieldEvery of [1, 2, 5, 7, 1000]) {
      const yielding = await computePayrollRunAsync(inputs, VERIFIED_RULE_PACKS, { yieldEvery });
      expect(yielding.runHash, `yieldEvery ${yieldEvery}`).toBe(sync.runHash);
    }
  });

  it('an empty run is handled the same way', async () => {
    const sync = computePayrollRun([], VERIFIED_RULE_PACKS);
    const yielding = await computePayrollRunAsync([], VERIFIED_RULE_PACKS);
    expect(yielding.results).toEqual(sync.results);
    expect(yielding.runHash).toBe(sync.runHash);
  });
});
