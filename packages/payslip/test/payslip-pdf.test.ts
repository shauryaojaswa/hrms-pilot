import { describe, expect, it } from 'vitest';
import { createHash } from 'node:crypto';
import { rupeesToPaise as R, formatINR, paise } from '@hrms/money';
import type { PayrollLine, PayrollResult } from '@hrms/payroll-engine';
import { buildPayslipModel, renderPayslipPdf, type PayslipInput } from '../src/index.js';
import { extractPdfText, pdfText } from '../src/pdf-text.js';

// ───────────────────────── fixtures ─────────────────────────
// The same hand-built PayrollResult the HTML/text tests use: this package
// presents what the engine already computed and never recomputes money.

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

const model = buildPayslipModel(input());

// ───────────────────────── the document ─────────────────────────

describe('renderPayslipPdf', () => {
  it('produces a PDF file', async () => {
    const pdf = await renderPayslipPdf(model);
    expect(pdf.subarray(0, 5).toString('latin1')).toBe('%PDF-');
    expect(pdf.subarray(-6).toString('latin1')).toContain('%%EOF');
  });

  it('is byte-identical across two renders of the same model', async () => {
    const first = await renderPayslipPdf(model);
    const second = await renderPayslipPdf(model);
    expect(first.equals(second)).toBe(true);
  });

  it('carries no timestamp of its own', async () => {
    const pdf = await renderPayslipPdf(model);
    const raw = pdf.toString('latin1');
    // The creation date is pinned, so it can never be "now".
    expect(raw).toContain('D:20200101000000Z');
    const thisYear = String(new Date().getFullYear());
    expect(raw).not.toContain(`D:${thisYear}`);
  });

  it('matches the golden digest', async () => {
    // The digest pins the EXACT bytes of the golden payslip. It changes when
    // the PDF writer, the embedded font or the layout changes - which is the
    // point: a payslip is evidence, and a change to it must be deliberate.
    const pdf = await renderPayslipPdf(model);
    const digest = createHash('sha256').update(pdf).digest('hex');
    expect(digest).toBe('f4b1080729783e36b56ac77b61c4d858431bb85ce35b1930481393ed1020ed61');
  });

  it('shows the rupee sign and not a mangled substitute', async () => {
    const pdf = await renderPayslipPdf(model);
    const text = pdfText(pdf);
    expect(text).toContain('₹32,000.00');
    expect(text).not.toContain('¹');
  });
});

// ───────────────────────── the round trip ─────────────────────────

describe('the payslip PDF against the model', () => {
  it('prints the gross, the deductions and the net exactly as the model says', async () => {
    const pdf = await renderPayslipPdf(model);
    const text = pdfText(pdf);
    expect(text).toContain(formatINR(paise(model.totals.grossPaise)));
    expect(text).toContain(formatINR(paise(model.totals.totalDeductionsPaise)));
    expect(text).toContain(formatINR(paise(model.totals.netPaise)));
  });

  it('prints every earning, deduction and employer contribution', async () => {
    const pdf = await renderPayslipPdf(model);
    const text = pdfText(pdf);
    for (const group of [model.earnings, model.deductions, model.employerContributions]) {
      for (const line of group) {
        expect(text).toContain(line.label);
        expect(text).toContain(formatINR(paise(line.amountPaise)));
      }
    }
  });

  it('prints the statutory components that exist and no others', async () => {
    const pdf = await renderPayslipPdf(model);
    const text = pdfText(pdf);
    // The labels are printed in capitals, as the HTML document prints them.
    expect(text).toContain('PF (EMPLOYEE)');
    expect(text).toContain('PF (EMPLOYER)');
    expect(text).toContain('ESI (EMPLOYER)');
    expect(text).toContain('PROFESSIONAL TAX');
    expect(text).toContain('LWF (EMPLOYER)');
    // No ESI_EMPLOYEE line was emitted, so the summary must not invent one.
    expect(text).not.toContain('ESI (EMPLOYEE)');
  });

  it('prints the net payable in words', async () => {
    const pdf = await renderPayslipPdf(model);
    const text = pdfText(pdf);
    expect(text).toContain('Rupees Twenty Eight Thousand Two Hundred Only');
  });

  it('prints the employee, the period and the attendance', async () => {
    const pdf = await renderPayslipPdf(model);
    const text = pdfText(pdf);
    expect(text).toContain('Asha Sharma');
    expect(text).toContain('E001');
    expect(text).toContain('November 2026');
    expect(text).toContain('2026-11-01');
    expect(text).toContain('2026-11-30');
    expect(text).toContain('PAYABLE DAYS');
    expect(text).toContain('30');
    expect(text).toContain('FACTOR');
  });

  it('prints the company identification', async () => {
    const pdf = await renderPayslipPdf(model);
    const text = pdfText(pdf);
    expect(text).toContain('Acme Technologies Pvt Ltd');
    expect(text).toContain('GSTIN 29ABCDE1234F1Z5');
    expect(text).toContain('PAN ABCDE1234F');
  });

  it('prints the warnings when the run had any', async () => {
    const withWarning = buildPayslipModel(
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
    const pdf = await renderPayslipPdf(withWarning);
    const text = pdfText(pdf);
    expect(text).toContain('WARNINGS');
    expect(text).toContain('[WARNING] PT_VARIANT_FALLBACK: Default PT variant applied.');
  });

  it('prints no warnings section when the run had none', async () => {
    const pdf = await renderPayslipPdf(model);
    const text = pdfText(pdf);
    expect(text).not.toContain('WARNINGS');
  });

  it('prints the rule pack versions in a stable order', async () => {
    const pdf = await renderPayslipPdf(model);
    const text = pdfText(pdf);
    expect(text).toContain('LWF 2026.1');
    expect(text).toContain('PF 2026.2');
    expect(text).toContain('PT 2026.1');
  });

  it('prints each amount once per document line', async () => {
    const pdf = await renderPayslipPdf(model);
    const lines = extractPdfText(pdf);
    const netLines = lines.filter((line) => line === formatINR(paise(model.totals.netPaise)));
    expect(netLines.length).toBe(1);
  });
});

// ───────────────────────── a payslip that does not fit ─────────────────────────

describe('a payslip with more lines than a page holds', () => {
  const earnings = Array.from({ length: 60 }, (_, index) =>
    line(`EARN_${index}`, `Earning ${index}`, 'EARNING', String(100000 + index)),
  );
  const deductions = Array.from({ length: 60 }, (_, index) =>
    line(`DED_${index}`, `Deduction ${index}`, 'DEDUCTION', String(1000 + index)),
  );
  const longModel = buildPayslipModel(input({ result: result({ lines: [...earnings, ...deductions] }) }));

  it('keeps every component and every total', async () => {
    const pdf = await renderPayslipPdf(longModel);
    const text = pdfText(pdf);
    for (const item of [...earnings, ...deductions]) {
      expect(text).toContain(item.code);
    }
    // The money is the point of the document: it must not fall off the page.
    expect(text).toContain(formatINR(paise(longModel.totals.grossPaise)));
    expect(text).toContain(formatINR(paise(longModel.totals.netPaise)));
    expect(text).toContain('Rupees Twenty Eight Thousand Two Hundred Only');
    expect(text).toContain('PAYABLE DAYS');
    expect(text).toContain('Rule pack versions');
  });

  it('keeps the earnings and the deductions side by side', async () => {
    const pdf = await renderPayslipPdf(longModel);
    const lines = extractPdfText(pdf);
    const firstDeduction = lines.findIndex((line) => line.includes('DED_0'));
    const firstEarning = lines.findIndex((line) => line.includes('EARN_0'));
    // The two columns advance together: the first deduction sits next to the
    // first earning, not after the whole earnings table.
    expect(Math.abs(firstDeduction - firstEarning)).toBeLessThan(4);
  });
});
