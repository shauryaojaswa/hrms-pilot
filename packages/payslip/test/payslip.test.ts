import { describe, expect, it } from 'vitest';
import { rupeesToPaise as R } from '@hrms/money';
import type { PayrollLine, PayrollResult } from '@hrms/payroll-engine';
import {
  buildPayslipModel,
  formatIndianWords,
  renderPayslipHtml,
  renderPayslipText,
} from '../src/index.js';
import type { PayslipInput } from '../src/index.js';

// ───────────────────────── fixtures ─────────────────────────
// A PayrollResult is built by hand: this package must stay dependency-light and
// only ever presents what the engine already computed.

function line(
  code: string,
  name: string,
  kind: PayrollLine['kind'],
  amount: string,
): PayrollLine {
  return { code, name, kind, amountPaise: R(amount), trace: { rule: 'fixture' } };
}

function result(overrides: Partial<PayrollResult> = {}): PayrollResult {
  return {
    employeeId: 'emp-1',
    employeeCode: 'E001',
    lines: [
      line('BASIC', 'Basic', 'EARNING', '20000'),
      line('HRA', 'House Rent Allowance', 'EARNING', '8000'),
      line('SPECIAL_ALLOWANCE', 'Special Allowance', 'EARNING', '4000'),
      line('PF_EMPLOYEE', 'Provident Fund (Employee)', 'DEDUCTION', '3600'),
      line('PT', 'Professional Tax', 'DEDUCTION', '200'),
      line('PF_EMPLOYER', 'Provident Fund (Employer)', 'EMPLOYER', '3600'),
      line('ESI_EMPLOYER', 'ESI (Employer)', 'EMPLOYER', '650'),
      line('LWF_EMPLOYER', 'LWF (Employer)', 'EMPLOYER', '20'),
      line('LOP_IMPACT', 'Loss of Pay Impact', 'INFORMATIONAL', '0'),
    ],
    grossPaise: R('32000'),
    employeeDeductionsPaise: R('3800'),
    netPaise: R('28200'),
    employerContributionsPaise: R('4270'),
    lopImpactPaise: R('0'),
    payableDays: '30',
    lopDays: '0',
    factor: '1',
    statutoryWagesPaise: R('32000'),
    paymentWagesPaise: R('32000'),
    wageAddBackPaise: R('0'),
    rulePackVersions: { PF: '2026.2', PT: '2026.1' },
    engineVersion: '1.0.0',
    inputHash: 'in-hash',
    outputHash: 'out-hash',
    exceptions: [],
    ...overrides,
  };
}

function input(overrides: Partial<PayslipInput> = {}): PayslipInput {
  return {
    employee: {
      employeeCode: 'E001',
      fullName: 'Asha Sharma',
      designation: 'Payroll Engineer',
      department: 'Finance',
      location: 'Bengaluru',
      dateOfJoining: '2020-01-01',
      bankAccountLast4: '4321',
    },
    period: {
      year: 2026,
      month: 11,
      label: 'November 2026',
      periodStart: '2026-11-01',
      periodEnd: '2026-11-30',
    },
    result: result(),
    company: {
      name: 'Acme Technologies Pvt Ltd',
      addressLines: ['1st Floor, MG Road', 'Bengaluru 560001'],
      gstin: '29ABCDE1234F1Z5',
      pan: 'ABCDE1234F',
      pfCode: 'KN/BNG/0001234',
      esiCode: '53000123450000101',
    },
    rulePackVersions: { PF: '2026.2', PT: '2026.1', LWF: '2026.1' },
    ...overrides,
  };
}

// ───────────────────────── grouping & totals ─────────────────────────

describe('buildPayslipModel', () => {
  it('groups lines by kind and preserves the engine order', () => {
    const model = buildPayslipModel(input());

    expect(model.earnings.map((l) => l.code)).toEqual(['BASIC', 'HRA', 'SPECIAL_ALLOWANCE']);
    expect(model.deductions.map((l) => l.code)).toEqual(['PF_EMPLOYEE', 'PT']);
    expect(model.employerContributions.map((l) => l.code)).toEqual([
      'PF_EMPLOYER',
      'ESI_EMPLOYER',
      'LWF_EMPLOYER',
    ]);
    expect(model.informational.map((l) => l.code)).toEqual(['LOP_IMPACT']);
    expect(model.earnings[0]).toEqual({
      code: 'BASIC',
      label: 'Basic',
      amountPaise: R('20000'),
    });
  });

  it('takes totals from the result instead of recomputing them from lines', () => {
    // Deliberately inconsistent with the lines: the payslip must still trust
    // the engine's numbers.
    const skewed = result({
      grossPaise: R('99999'),
      employeeDeductionsPaise: R('111'),
      netPaise: R('99888'),
    });

    const model = buildPayslipModel(input({ result: skewed }));

    expect(model.totals.grossPaise).toBe(R('99999'));
    expect(model.totals.totalDeductionsPaise).toBe(R('111'));
    expect(model.totals.netPaise).toBe(R('99888'));
    expect(model.totals.employerCostPaise).toBe(R('99999') + R('4270'));
  });

  it('picks statutory components by their line codes', () => {
    const model = buildPayslipModel(input());

    expect(model.statutory.pfEmployeePaise).toBe(R('3600'));
    expect(model.statutory.pfEmployerPaise).toBe(R('3600'));
    expect(model.statutory.esiEmployerPaise).toBe(R('650'));
    expect(model.statutory.lwfEmployerPaise).toBe(R('20'));
    expect(model.statutory.ptPaise).toBe(R('200'));
    // No ESI_EMPLOYEE line was emitted → the field stays absent, not zero.
    expect(model.statutory.esiEmployeePaise).toBeUndefined();
  });

  it('maps exceptions to warning strings', () => {
    const model = buildPayslipModel(
      input({
        result: result({
          exceptions: [
            {
              code: 'PT_VARIANT_FALLBACK',
              severity: 'WARNING',
              message: 'Default PT variant applied.',
            },
          ],
        }),
      }),
    );

    expect(model.warnings).toEqual(['[WARNING] PT_VARIANT_FALLBACK: Default PT variant applied.']);
  });
});

// ───────────────────────── Indian number words ─────────────────────────

describe('formatIndianWords', () => {
  it('handles zero', () => {
    expect(formatIndianWords(0n)).toBe('Rupees Zero Only');
  });

  it('handles one lakh', () => {
    expect(formatIndianWords(R('100000'))).toBe('Rupees One Lakh Only');
  });

  it('handles one crore', () => {
    expect(formatIndianWords(R('10000000'))).toBe('Rupees One Crore Only');
  });

  it('groups a 9-digit amount as crore / lakh / thousand', () => {
    expect(formatIndianWords(R('987654321'))).toBe(
      'Rupees Ninety Eight Crore Seventy Six Lakh Fifty Four Thousand Three Hundred Twenty One Only',
    );
  });

  it('matches the documented example', () => {
    expect(formatIndianWords(R('12345678'))).toBe(
      'Rupees One Crore Twenty Three Lakh Forty Five Thousand Six Hundred Seventy Eight Only',
    );
  });

  it('adds the paise part when it is non-zero', () => {
    expect(formatIndianWords(12345n)).toBe(
      'Rupees One Hundred Twenty Three and Paise Forty Five Only',
    );
  });
});

// ───────────────────────── HTML rendering ─────────────────────────

describe('renderPayslipHtml', () => {
  it('escapes untrusted employee and company text', () => {
    const evil = input({
      employee: {
        employeeCode: 'E001',
        fullName: 'Asha <script>alert("x")</script> Sharma',
      },
      company: {
        name: 'Acme <b>& Co</b>',
        addressLines: ['<img src=x onerror=alert(1)>'],
      },
    });

    const html = renderPayslipHtml(buildPayslipModel(evil));

    expect(html).not.toContain('<script>');
    expect(html).not.toContain('<img');
    expect(html).toContain('&lt;script&gt;');
    expect(html).toContain('Asha &lt;script&gt;alert(&quot;x&quot;)&lt;/script&gt; Sharma');
    expect(html).toContain('Acme &lt;b&gt;&amp; Co&lt;/b&gt;');
    expect(html).toContain('&lt;img src=x onerror=alert(1)&gt;');
  });

  it('is byte-identical across renders of the same input', () => {
    const first = renderPayslipHtml(buildPayslipModel(input()));
    const second = renderPayslipHtml(buildPayslipModel(input()));
    expect(first).toBe(second);
  });

  it('shows the Indian-grouped gross, deductions and net amounts', () => {
    const html = renderPayslipHtml(buildPayslipModel(input()));

    expect(html).toContain('data-testid="gross"');
    expect(html).toContain('₹32,000.00');
    expect(html).toContain('data-testid="deductions"');
    expect(html).toContain('₹3,800.00');
    expect(html).toContain('data-testid="net"');
    expect(html).toContain('₹28,200.00');
    expect(html).toContain('data-testid="employee"');
    expect(html).toContain('data-testid="period"');
    expect(html).toContain('Rupees Twenty Eight Thousand Two Hundred Only');
  });

  it('omits the warnings section when there are no exceptions', () => {
    const html = renderPayslipHtml(buildPayslipModel(input()));
    expect(html).not.toContain('class="warnings"');
  });
});

// ───────────────────────── text rendering ─────────────────────────

describe('renderPayslipText', () => {
  it('renders a plain-text payslip with no markup', () => {
    const text = renderPayslipText(buildPayslipModel(input()));

    expect(text).toContain('Acme Technologies Pvt Ltd');
    expect(text).toContain('EARNINGS');
    expect(text).toContain('₹32,000.00');
    expect(text).toContain('₹28,200.00');
    expect(text).not.toContain('<');
  });

  it('is deterministic and keeps amount rows within the fixed width', () => {
    const first = renderPayslipText(buildPayslipModel(input()));
    const second = renderPayslipText(buildPayslipModel(input()));
    expect(first).toBe(second);

    const amountRows = first.split('\n').filter((row) => row.includes('₹'));
    expect(amountRows.length).toBeGreaterThan(0);
    for (const row of amountRows) expect(row.length).toBeLessThanOrEqual(64);
  });
});
