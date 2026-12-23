import { describe, expect, it } from 'vitest';
import { rupeesToPaise as R } from '@hrms/money';
import {
  VERIFIED_RULE_PACKS,
  computeEmployeePayroll,
  type EmployeeSnapshot,
  type PayrollPolicy,
} from '@hrms/payroll-engine';

const POLICY: PayrollPolicy = {
  lopModel: 'FIXED_DIVISOR',
  lopDivisor: 30,
  otDivisorDays: 26,
  otHoursPerDay: 8,
  otMultiplier: '2',
  wageFloorEnabled: false,
  gratuityProvisionRate: '0.0481',
  bonusProvisionRate: '0.0833',
  minimumNetPaise: null,
};

function snapshot(overrides: Partial<EmployeeSnapshot> = {}): EmployeeSnapshot {
  return {
    employeeId: 'app1',
    employeeCode: 'APP-1',
    joinDate: '2026-01-01',
    exitDate: null,
    state: 'MH',
    localBody: null,
    structure: {
      code: 'STIPEND',
      name: 'Stipend',
      components: [
        {
          code: 'STIPEND',
          name: 'Stipend',
          kind: 'EARNING',
          source: 'FIXED',
          rounding: 'PAISE_HALF_UP',
          prorate: true,
          balancing: false,
          character: 'SPECIAL_ALLOWANCE',
          exemptUnder: 'NONE',
        },
      ],
    },
    monthly: { STIPEND: R('12000') },
    attendance: {
      presentDays: 22,
      halfDays: 0,
      absentDays: 0,
      lopLeaveDays: 0,
      paidLeaveDays: 0,
      weeklyOffDays: 8,
      holidayDays: 0,
      onDutyDays: 0,
      otMinutes: 0,
    },
    days: null,
    oneTime: [],
    loans: [],
    pf: { applicable: false, wageBasis: 'CEILING', epsEligible: false, vpfRate: null },
    esi: { applicable: false },
    pt: { exempt: true, gender: 'MALE', ageYears: 20 },
    lwf: { exempt: true, supervisory: false },
    gratuity: { eligible: false, yearsOfService: '0' },
    bonus: { daysWorkedInYear: 240 },
    tds: null,
    ...overrides,
  };
}

const PERIOD = { periodStart: '2026-11-01', periodEnd: '2026-11-30', financialYear: '2026-27' };

function run(s: EmployeeSnapshot) {
  return computeEmployeePayroll({
    snapshot: s,
    period: PERIOD,
    policy: POLICY,
    rulePacks: VERIFIED_RULE_PACKS,
  });
}

describe('apprentice loud warning (owner decision 7)', () => {
  it('raises APPRENTICE_STATUTORY_OFF as a WARNING for NAPS and NATS, never a blocker', () => {
    for (const type of ['APPRENTICE_NAPS', 'APPRENTICE_NATS']) {
      const result = run(snapshot({ employmentType: type }));
      const warnings = result.exceptions.filter((e) => e.code === 'APPRENTICE_STATUTORY_OFF');
      expect(warnings).toHaveLength(1);
      expect(warnings[0]!.severity).toBe('WARNING');
      expect(warnings[0]!.message).toContain(type);
      expect(result.exceptions.filter((e) => e.code === 'APPRENTICE_STATUTORY_OFF' && e.severity === 'BLOCKER')).toHaveLength(0);
      // All statutory deductions are zero with flags off.
      expect(result.employeeDeductionsPaise).toBe(0n);
      expect(result.grossPaise).toBe(R('12000'));
    }
  });

  it('never raises the apprentice warning for a regular employee', () => {
    const result = run(snapshot({ pf: { applicable: true, wageBasis: 'CEILING', epsEligible: true, vpfRate: null }, pt: { exempt: false, gender: 'MALE', ageYears: 30 } }));
    expect(result.exceptions.some((e) => e.code === 'APPRENTICE_STATUTORY_OFF')).toBe(false);
  });
});
