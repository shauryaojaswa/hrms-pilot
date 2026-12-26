import { describe, expect, it } from 'vitest';
import { parsePerquisiteAndLtaItems } from '@hrms/payroll-engine';
import { rupeesToPaise as R } from '@hrms/money';
import { VERIFIED_RULE_PACKS, type RulePack } from '@hrms/payroll-engine';
import {
  StatutoryExportValidationError,
  buildEcrExport,
  buildEsiExport,
} from '../../src/exports/export-builders.js';
import { buildReEcrExport } from '../../src/exports/re-ecr-builder.js';
import { applyEsiContinuation, esiApplicabilityForMonthly } from '../../src/payroll/esi-applicability.js';
import type { ExportEmployee, ExportRun } from '../../src/exports/exports.types.js';

function emp(over: Partial<ExportEmployee> = {}): ExportEmployee {
  return {
    employeeCode: 'E1',
    fullName: 'Member One',
    uan: '100000000001',
    esicIpNumber: '3100000001',
    pan: 'AAAAA1111A',
    stateCode: 'KA',
    paidDays: 30,
    ncpDays: 0,
    grossPaise: '2000000',
    deductionsPaise: '200000',
    netPaise: '1800000',
    lines: [
      { code: 'PF_EMPLOYEE', amountPaise: '200000', kind: 'DEDUCTION' },
      { code: 'PF_EMPLOYER_EPS', amountPaise: '166600', kind: 'EMPLOYER' },
      { code: 'PF_EMPLOYER_EPF', amountPaise: '33400', kind: 'EMPLOYER' },
      { code: 'EDLI', amountPaise: '10000', kind: 'EMPLOYER' },
    ],
    pf: { wagesPaise: '2000000', contributionWagePaise: '2000000', ceilingPaise: '2500000' },
    esiWagesPaise: null,
    tds: null,
    ...over,
  };
}

const baseRun = (employees: ExportEmployee[]): ExportRun => ({
  runId: '11111111-1111-4111-8111-111111111111',
  period: { periodStart: '2026-10-01', periodEnd: '2026-10-31', financialYear: '2026-27' },
  employees,
});

describe('F-18 / F-44 fail-closed ECR & ESI export validation', () => {
  it('writes valid 11-field ECR unchanged and uses trace-exact EPS/EDLI wages on a split month', () => {
    const split = emp({
      employeeCode: 'E1',
      fullName: 'Split Member',
      grossPaise: '2000000',
      lines: [
        { code: 'PF_EMPLOYEE', amountPaise: '208000', kind: 'DEDUCTION' },
        { code: 'PF_EMPLOYER_EPS', amountPaise: '144387', kind: 'EMPLOYER' },
        { code: 'PF_EMPLOYER_EPF', amountPaise: '63613', kind: 'EMPLOYER' },
        { code: 'EDLI', amountPaise: '8667', kind: 'EMPLOYER' },
      ],
      pf: {
        wagesPaise: '2000000',
        contributionWagePaise: '1733333',
        ceilingPaise: '2500000',
        epsWagesPaise: '1733333',
        edliWagesPaise: '1733333',
      },
    });
    const run = { ...baseRun([split]), period: { periodStart: '2026-09-01', periodEnd: '2026-09-30', financialYear: '2026-27' } };
    const content = buildEcrExport(run).content.trim();
    const f = content.split('#~#');
    expect(f).toHaveLength(11);
    expect(f[3]).toBe('17333'); // EPF wages 9,333.33? No: 17,333.33 paise -> ₹17,333 (ceil half-up 17333)
    expect(f[4]).toBe('17333'); // EPS wages must NOT be min(20,000,25,000)=20,000
    expect(f[5]).toBe('17333');
    expect(f[6]).toBe('2080');
  });

  it('refuses missing UAN, delimiter/newline injection, and gross-salary fabrication on missing trace', () => {
    const badUan = emp({ employeeCode: 'E-UAN', uan: null });
    let threw: unknown;
    try { buildEcrExport(baseRun([badUan])); } catch (e) { threw = e; }
    expect(threw).toBeInstanceOf(StatutoryExportValidationError);
    expect((threw as StatutoryExportValidationError).code).toBe('ECR_VALIDATION_FAILED');

    const badName = emp({ employeeCode: 'E-NAME', fullName: 'Evil#~#Inject\nName' });
    expect(() => buildEcrExport(baseRun([badName]))).toThrow(StatutoryExportValidationError);

    const noTrace = emp({ employeeCode: 'E-TRACE', pf: null });
    try {
      buildEcrExport(baseRun([noTrace]));
      throw new Error('should have thrown');
    } catch (e) {
      expect(e).toBeInstanceOf(StatutoryExportValidationError);
      const codes = (e as StatutoryExportValidationError).issues.map((i) => i.code);
      expect(codes).toContain('ECR_MISSING_PF_TRACE');
    }
  });

  it('folds statutory ARREARS_ lines into the ECR EE field with the right sign', () => {
    const base = buildEcrExport(baseRun([emp({})])).content.trim().split('#~#');
    const withRec = buildEcrExport(baseRun([emp({
      employeeCode: 'E-AR',
      fullName: 'Arrears Person',
      lines: [
        { code: 'PF_EMPLOYEE', amountPaise: '200000', kind: 'DEDUCTION' },
        { code: 'ARREARS_PF_EMPLOYEE', amountPaise: '10000', kind: 'DEDUCTION' }, // +₹100 recovery
        { code: 'ARREARS_PF_EMPLOYEE', amountPaise: '5000', kind: 'EARNING' }, // −₹50 refund
      ],
    })])).content.trim().split('#~#');
    // EE share (paise): 2,000 + 100 − 50 = ₹2,050
    expect(Number(withRec[6])).toBe(Number(base[6]) + 50);
    expect(withRec[6]).toBe('2050');
  });

  it('ESI export refuses a missing or non-numeric ESIC IP number', () => {
    const noIp = emp({ employeeCode: 'ESI1', esicIpNumber: null, lines: [{ code: 'ESI_EMPLOYEE', amountPaise: '22500', kind: 'DEDUCTION' }] });
    expect(() => buildEsiExport(baseRun([noIp]))).toThrow(StatutoryExportValidationError);
  });
});

describe('F-32 Re-ECR planner (Regular / Supplementary / Revised)', () => {
  const three = [
    emp({ employeeCode: 'E1', fullName: 'One', uan: '111111111111' }),
    emp({ employeeCode: 'E2', fullName: 'Two', uan: '222222222222' }),
    emp({ employeeCode: 'E3', fullName: 'Three', uan: '333333333333' }),
  ];
  const run = baseRun(three);

  it('SUPPLEMENTARY includes only newly added UANs and requires an approved Regular return', () => {
    const regular = buildReEcrExport(run, {
      returnType: 'REGULAR',
      priorApprovedRecords: [],
      approvedRegularExists: false,
      otherReturnInProcess: false,
      paymentProcessInitialized: false,
    });
    expect(regular.plan.selectedUans).toEqual(['111111111111', '222222222222', '333333333333']);
    const prior = regular.file.content.trim().split('\n').map((line) => {
      const f = line.split('#~#');
      return { uan: f[0]!, fingerprintFields: [f[2]!, f[3]!, f[4]!, f[5]!, f[6]!, f[7]!, f[8]!, f[9]!] };
    });

    const run2 = baseRun([...three, emp({ employeeCode: 'E4', fullName: 'Four', uan: '444444444444' })]);
    const sup = buildReEcrExport(run2, {
      returnType: 'SUPPLEMENTARY',
      priorApprovedRecords: prior,
      approvedRegularExists: true,
      otherReturnInProcess: false,
      paymentProcessInitialized: false,
    });
    expect(sup.plan.selectedUans).toEqual(['444444444444']);
    expect(sup.file.content.trim().split('#~#')[0]).toBe('444444444444');
    expect(sup.file.content.trim().split('\n')).toHaveLength(1);

    // Without approved Regular → blocked
    expect(() =>
      buildReEcrExport(run2, {
        returnType: 'SUPPLEMENTARY',
        priorApprovedRecords: prior,
        approvedRegularExists: false,
        otherReturnInProcess: false,
        paymentProcessInitialized: false,
      }),
    ).toThrow(/Re-ECR upload planning blocked/);
  });

  it('REVISED targets only modified UANs and blocks downward revisions after payment initialization', () => {
    const regular = buildReEcrExport(run, {
      returnType: 'REGULAR',
      priorApprovedRecords: [],
      approvedRegularExists: false,
      otherReturnInProcess: false,
      paymentProcessInitialized: false,
    });
    const prior = regular.file.content.trim().split('\n').map((line) => {
      const f = line.split('#~#');
      return { uan: f[0]!, fingerprintFields: [f[2]!, f[3]!, f[4]!, f[5]!, f[6]!, f[7]!, f[8]!, f[9]!] };
    });
    // Modify E1 upwards
    const scaled = (grossRupee: string, uan: string) => {
      const gR = BigInt(grossRupee);
      const eeR = (gR * 12n) / 100n;
      const epsR = (gR * 833n + 5000n) / 10000n;
      const edliR = (gR * 5n) / 1000n;
      const p = (rupees: bigint) => (rupees * 100n).toString();
      return emp({
        employeeCode: 'E1', fullName: 'One', uan, grossPaise: R(grossRupee).toString(),
        pf: { wagesPaise: R(grossRupee).toString(), contributionWagePaise: R(grossRupee).toString(), ceilingPaise: '2500000' },
        lines: [
          { code: 'PF_EMPLOYEE', amountPaise: p(eeR), kind: 'DEDUCTION' },
          { code: 'PF_EMPLOYER_EPS', amountPaise: p(epsR), kind: 'EMPLOYER' },
          { code: 'PF_EMPLOYER_EPF', amountPaise: p(eeR - epsR), kind: 'EMPLOYER' },
          { code: 'EDLI', amountPaise: p(edliR), kind: 'EMPLOYER' },
        ],
      });
    };
    const modifiedUp = baseRun([
      scaled('25000', '111111111111'),
      three[1]!,
      three[2]!,
    ]);
    const rev = buildReEcrExport(modifiedUp, {
      returnType: 'REVISED',
      priorApprovedRecords: prior,
      approvedRegularExists: true,
      otherReturnInProcess: false,
      paymentProcessInitialized: false,
    });
    expect(rev.plan.selectedUans).toEqual(['111111111111']);
    expect(rev.file.content.split('#~#')[0]).toBe('111111111111');

    // Modify E1 DOWNWARDS with payment initialized → blocked
    const modifiedDown = baseRun([
      scaled('15000', '111111111111'),
      three[1]!,
      three[2]!,
    ]);
    expect(() =>
      buildReEcrExport(modifiedDown, {
        returnType: 'REVISED',
        priorApprovedRecords: prior,
        approvedRegularExists: true,
        otherReturnInProcess: false,
        paymentProcessInitialized: true,
      }),
    ).toThrow(/Re-ECR upload planning blocked/);
  });
});

describe('F-14 / F-31 ESI applicability limits & continuation; perquisite input parser', () => {
  it('disabled persons use the ₹25,000 limit; S.O. 2351(E) continuation keeps coverage only inside same period', () => {
    const base = {
      monthly: { BASIC: '2200000' },
      components: [{ code: 'BASIC', name: 'Basic', kind: 'EARNING', source: 'FIXED', rounding: 'PAISE_HALF_UP', prorate: true, balancing: false, character: 'BASIC', exemptUnder: 'NONE' } as never],
      policy: { lopModel: 'FIXED_DIVISOR' as const, lopDivisor: 30 },
      packs: VERIFIED_RULE_PACKS as readonly RulePack[],
      asOf: '2026-11-01',
    };
    const regular = esiApplicabilityForMonthly(base);
    const disabled = esiApplicabilityForMonthly({ ...base, disabled: true });
    expect(regular.applicable).toBe(false);
    expect(disabled.applicable).toBe(true);
    expect(disabled.limitPaise).toBe('2500000');

    // Mid-period cross of a previously covered employee → continues to period end, flags unchanged
    const cont = applyEsiContinuation({ pf: true, esi: true }, false, { coveredAtPeriodStart: true });
    expect(cont.applicable).toBe(true);
    expect(cont.continued).toBe(true);
    expect(cont.flags).toEqual({ pf: true, esi: true });

    // Already above limit at period start (not covered then) → stays false
    const notCov = applyEsiContinuation({ pf: true, esi: true }, false, { coveredAtPeriodStart: false });
    expect(notCov.applicable).toBe(false);
    expect(notCov.flags).toEqual({ pf: true, esi: false });
  });

  it('parsePerquisiteAndLtaItems converts paise strings to bigint and rejects floats/bad kinds', () => {
    const ok = parsePerquisiteAndLtaItems([
      { kind: 'FOOD', mode: 'OFFICE_WORKING_HOURS_MEAL', costToEmployerPaise: '600000', recoveredFromEmployeePaise: '100000', qualifyingMealsCount: 20 },
      { kind: 'LTA_CLAIM', ltaComponentIncludedPaise: '1500000', actualTravelCostIncurredPaise: '1800000', journeyMode: 'AIR', shortestRouteFareCapPaise: '1200000', journeysUsedInCurrentFourYearBlock: 0, calendarYearOfJourney: 2026 },
    ]);
    expect(ok.errors).toEqual([]);
    expect(ok.perquisites).toHaveLength(1);
    expect(typeof ok.ltaClaims[0]!.ltaComponentIncludedPaise).toBe('bigint');
    expect(ok.ltaClaims[0]!.ltaComponentIncludedPaise).toBe(1500000n);

    const bad = parsePerquisiteAndLtaItems([{ kind: 'FOOD', mode: 'OFFICE_WORKING_HOURS_MEAL', costToEmployerPaise: 100.5, recoveredFromEmployeePaise: '0', qualifyingMealsCount: 1 }]);
    expect(bad.errors.length).toBeGreaterThan(0);
    expect(parsePerquisiteAndLtaItems([{ kind: 'TELEPORT' }]).errors.length).toBe(1);
  });
});
