import { describe, expect, it } from 'vitest';
import {
  EMPLOYEE_REGISTER_HEADER,
  ESI_HEADER,
  FORM_24Q_HEADER,
  LWF_HEADER,
  PT_HEADER,
  build24QExport,
  buildEcrExport,
  buildEmployeeRegisterExport,
  buildEsiExport,
  buildLwfExport,
  buildPtExport,
} from '../../src/exports/export-builders.js';
import { paiseToRupees } from '../../src/exports/export-money.js';
import type { ExportEmployee, ExportRun } from '../../src/exports/exports.types.js';

function employee(
  overrides: Partial<ExportEmployee> & Pick<ExportEmployee, 'employeeCode' | 'fullName'>,
): ExportEmployee {
  return {
    uan: null,
    esicIpNumber: null,
    pan: null,
    stateCode: '',
    paidDays: 0,
    ncpDays: 0,
    grossPaise: '0',
    deductionsPaise: '0',
    netPaise: '0',
    lines: [],
    pf: null,
    esiWagesPaise: null,
    tds: null,
    ...overrides,
  };
}

// Deliberately NOT sorted: every builder must order by employee code.
const run: ExportRun = {
  runId: '11111111-1111-4111-8111-111111111111',
  period: { periodStart: '2026-06-01', periodEnd: '2026-06-30', financialYear: '2026-27' },
  employees: [
    employee({
      employeeCode: 'EMP002',
      fullName: 'Bhavna Rao',
      uan: '100000000002',
      esicIpNumber: '3100000002',
      pan: 'BBBBB2222B',
      stateCode: 'KA',
      paidDays: 30,
      grossPaise: '3000000',
      deductionsPaise: '400000',
      netPaise: '2600000',
      lines: [
        { code: 'PF_EMPLOYEE', amountPaise: '180000' },
        { code: 'PF_EMPLOYER_EPS', amountPaise: '125000' },
        { code: 'PF_EMPLOYER_EPF', amountPaise: '55000' },
        { code: 'EDLI', amountPaise: '15000' },
        { code: 'ESI_EMPLOYEE', amountPaise: '22500' },
        { code: 'ESI_EMPLOYER', amountPaise: '97500' },
        { code: 'PT', amountPaise: '20000' },
        { code: 'LWF_EMPLOYEE', amountPaise: '2000' },
        { code: 'LWF_EMPLOYER', amountPaise: '4000' },
        { code: 'TDS', amountPaise: '50000' },
      ],
      pf: { wagesPaise: '2500000', contributionWagePaise: '2500000', ceilingPaise: '2500000' },
      esiWagesPaise: '3000000',
      tds: { taxableIncomePaise: '120000000', taxPaise: '6500000', cessPaise: '260000' },
    }),
    employee({
      // Rounding case: 1234.50 → 1235, 0.50 → 1, 1234.00 → 1234 (HALF-UP).
      employeeCode: 'EMP003',
      fullName: 'Chitra Nair',
      stateCode: 'TN',
      paidDays: 1,
      grossPaise: '123450',
      deductionsPaise: '50',
      netPaise: '123400',
    }),
    employee({
      employeeCode: 'EMP001',
      fullName: 'Aarav Sharma',
      uan: '100000000001',
      stateCode: 'MH',
      paidDays: 28,
      ncpDays: 2,
      grossPaise: '2000000',
      deductionsPaise: '250000',
      netPaise: '1750000',
      lines: [
        { code: 'PF_EMPLOYEE', amountPaise: '120000' },
        { code: 'PF_EMPLOYER_EPS', amountPaise: '83300' },
        { code: 'PF_EMPLOYER_EPF', amountPaise: '36700' },
        { code: 'EDLI', amountPaise: '10000' },
        { code: 'PT', amountPaise: '20000' },
      ],
      pf: { wagesPaise: '2000000', contributionWagePaise: '2000000', ceilingPaise: '2500000' },
    }),
  ],
};

function lines(content: string): string[] {
  // Every file ends with '\n' → the last element is ''.
  return content.split('\n');
}

describe('paise → whole rupees', () => {
  it('rounds HALF-UP with integer division only', () => {
    expect(paiseToRupees('0')).toBe(0n);
    expect(paiseToRupees('49')).toBe(0n);
    expect(paiseToRupees('50')).toBe(1n);
    expect(paiseToRupees('149')).toBe(1n);
    expect(paiseToRupees('150')).toBe(2n);
    expect(paiseToRupees('123450')).toBe(1235n);
    expect(paiseToRupees('-150')).toBe(-2n);
  });
});

describe('ECR export', () => {
  it('writes one rupee-denominated member line per PF member, in the official layout', () => {
    const file = buildEcrExport(run);
    expect(file.filename).toBe('ecr_2026-06.txt');
    expect(file.contentType).toBe('text/plain; charset=utf-8');
    expect(lines(file.content)).toEqual([
      // The official ECR layout: `#~#` separated, NO header row and NO total
      // row — the portal reads every line as a member.
      '100000000001#~#Aarav Sharma#~#20000#~#20000#~#20000#~#20000#~#1200#~#833#~#367#~#2#~#0',
      '100000000002#~#Bhavna Rao#~#30000#~#25000#~#25000#~#25000#~#1800#~#1250#~#550#~#0#~#0',
      '',
    ]);
    // Rupee file: no decimal point can appear in a money column.
    expect(file.content).not.toMatch(/\d\.\d/);
    // No header or trailer may leak into the upload.
    expect(file.content).not.toContain('TOTAL');
    expect(file.content).not.toContain('|');
  });
});

describe('ESI export', () => {
  it('lists ESI members with days, wages and both shares in rupees', () => {
    const file = buildEsiExport(run);
    expect(file.filename).toBe('esi_2026-06.csv');
    expect(lines(file.content)).toEqual([
      ESI_HEADER,
      '3100000002,Bhavna Rao,30,30000,225,975',
      'TOTAL,,30,30000,225,975',
      '',
    ]);
  });
});

describe('PT export', () => {
  it('lists PT deducted per employee with the state and a total', () => {
    const file = buildPtExport(run);
    expect(file.filename).toBe('pt_2026-06.csv');
    expect(lines(file.content)).toEqual([
      PT_HEADER,
      'MH,EMP001,Aarav Sharma,20000,200',
      'KA,EMP002,Bhavna Rao,30000,200',
      'TOTAL,,,50000,400',
      '',
    ]);
  });
});

describe('LWF export', () => {
  it('lists employee/employer shares with establishment totals', () => {
    const file = buildLwfExport(run);
    expect(file.filename).toBe('lwf_2026-06.csv');
    expect(lines(file.content)).toEqual([
      LWF_HEADER,
      'KA,EMP002,Bhavna Rao,20,40',
      'TOTAL,,,20,40',
      '',
    ]);
  });
});

describe('24Q export', () => {
  it('writes a labelled NSDL data feed with the salary columns', () => {
    const file = build24QExport(run);
    expect(file.filename).toBe('24q_2026-06.csv');
    expect(lines(file.content)).toEqual([
      '# 24Q salary data feed for the NSDL RPU - a DATA FEED, not a signed quarterly return.',
      '# Amounts are whole rupees. Total Tax Deducted is the TDS withheld in this run; Date of Deduction is the period end.',
      FORM_24Q_HEADER,
      'BBBBB2222B,Bhavna Rao,192,1200000,65000,2600,500,2026-06-30',
      '',
    ]);
  });
});

describe('employee register export', () => {
  it('lists every employee and sums paise BEFORE converting to rupees', () => {
    const file = buildEmployeeRegisterExport(run);
    expect(file.filename).toBe('employee-register_2026-06.csv');
    expect(lines(file.content)).toEqual([
      EMPLOYEE_REGISTER_HEADER,
      'EMP001,Aarav Sharma,100000000001,,28,20000,2500,17500',
      'EMP002,Bhavna Rao,100000000002,3100000002,30,30000,4000,26000',
      'EMP003,Chitra Nair,,,1,1235,1,1234',
      // Totals are summed in paise first: 5123450 → 51235 (one rounding, no double round).
      'TOTAL,,,,59,51235,6501,44734',
      '',
    ]);
  });
});
