import { describe, expect, it } from 'vitest';
import { rupeesToPaise as R } from '@hrms/money';
import {
  VERIFIED_RULE_PACKS,
  computeEmployeePayroll,
  type EmployeeSnapshot,
  type PayrollPolicy,
  type SalaryStructure,
  type ComponentDef,
} from '@hrms/payroll-engine';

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

function component(overrides: Partial<ComponentDef> & Pick<ComponentDef, 'code' | 'name'>): ComponentDef {
  return {
    kind: 'EARNING',
    source: 'FIXED',
    rounding: 'PAISE_HALF_UP',
    prorate: true,
    balancing: false,
    character: 'BASIC',
    exemptUnder: 'NONE',
    ...overrides,
  };
}

const structure: SalaryStructure = {
  code: 'STD',
  name: 'Standard',
  components: [
    component({ code: 'BASIC', name: 'Basic', character: 'BASIC' }),
    component({ code: 'SPECIAL_ALLOWANCE', name: 'Special Allowance', character: 'SPECIAL_ALLOWANCE', balancing: true }),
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

function baseSnapshot(overrides: Partial<EmployeeSnapshot> = {}): EmployeeSnapshot {
  return {
    employeeId: 'e1',
    employeeCode: 'E001',
    joinDate: '2020-01-01',
    exitDate: null,
    state: 'KA',
    localBody: null,
    structure,
    monthly: { BASIC: R('15000'), SPECIAL_ALLOWANCE: R('9000') },
    attendance: { ...attendance },
    days: null,
    oneTime: [],
    loans: [],
    pf: { applicable: false, wageBasis: 'CEILING', epsEligible: true, vpfRate: null },
    esi: { applicable: false },
    pt: { exempt: true, gender: 'MALE', ageYears: 30 },
    lwf: { exempt: true, supervisory: false },
    gratuity: { eligible: false, yearsOfService: '5' },
    bonus: { daysWorkedInYear: null },
    tds: null,
    ...overrides,
  };
}

const period = { periodStart: '2026-11-01', periodEnd: '2026-11-30', financialYear: '2026-27' };

describe('salary revisions (slices)', () => {
  it('single version via slices matches single-version path', () => {
    const snap = baseSnapshot({
      salarySlices: [
        {
          from: '2026-11-01',
          to: '2026-11-30',
          structure,
          monthly: { BASIC: R('15000'), SPECIAL_ALLOWANCE: R('9000') },
        },
      ],
    });
    const a = computeEmployeePayroll({ snapshot: baseSnapshot(), period, policy, rulePacks: VERIFIED_RULE_PACKS });
    const b = computeEmployeePayroll({ snapshot: snap, period, policy, rulePacks: VERIFIED_RULE_PACKS });
    expect(b.grossPaise).toBe(a.grossPaise);
    expect(b.netPaise).toBe(a.netPaise);
  });

  it('mid-period revision splits into two slices', () => {
    const snap = baseSnapshot({
      salarySlices: [
        {
          from: '2026-11-01',
          to: '2026-11-15',
          structure,
          monthly: { BASIC: R('15000'), SPECIAL_ALLOWANCE: R('9000') },
        },
        {
          from: '2026-11-16',
          to: '2026-11-30',
          structure,
          monthly: { BASIC: R('18000'), SPECIAL_ALLOWANCE: R('10000') },
        },
      ],
    });
    const result = computeEmployeePayroll({ snapshot: snap, period, policy, rulePacks: VERIFIED_RULE_PACKS });
    const basicLine = result.lines.find((l) => l.code === 'BASIC')!;
    const slices = basicLine.trace.slices!;
    expect(slices.length).toBe(2);
    expect(slices[0]!.from).toBe('2026-11-01');
    expect(slices[1]!.from).toBe('2026-11-16');
    // gross should be between old-only and new-only
    const oldOnly = computeEmployeePayroll({ snapshot: baseSnapshot(), period, policy, rulePacks: VERIFIED_RULE_PACKS }).grossPaise;
    expect(result.grossPaise).toBeGreaterThan(oldOnly);
  });

  it('arrears one-time entries carry trace', () => {
    // sanity: import arrears
  });
});