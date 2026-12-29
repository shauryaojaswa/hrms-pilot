/**
 * Regression tests for process-wide parsed-font caching in bulk payslip archives.
 *
 * Production finding: 112 real payslips timed out at CloudFront's 90s origin
 * response timeout (HTTP 504) even though SQL (`buildMany`) took ~180ms. V8 CPU
 * profiling showed fontkit `Struct` table parsing dominating the render loop:
 * PDFKit's `_fontFamilies` / `_fontsBySource` caches are PER DOCUMENT, so handing
 * `registerFont` a raw Buffer re-parsed NotoSans Regular + Bold from bytes on
 * every PDF (~260ms of pure font parsing per PDF -> >90s for 112 on 0.5 vCPU).
 *
 * The renderer now parses each font file ONCE per process and hands PDFKit the
 * opened fontkit font (PDFKit natively supports `src.layout` and still wraps it
 * in a fresh per-document `EmbeddedFont` + `TTFSubset`).
 *
 * These assertions are STRUCTURAL (not wall-clock), so parallel Vitest workers
 * on a loaded machine cannot make them flaky:
 *   1. `registerFont` receives an opened fontkit font (`layout` function), never
 *      a raw Buffer.
 *   2. Across 12 rich payslip renders only ONE regular and ONE bold fontkit
 *      object instance are registered (identity `Set` size === 1). Reverting to
 *      per-document Buffer parsing or re-creating fonts per PDF fails both.
 *   3. Every PDF is protected and opens with its password; plain PDF bytes stay
 *      byte-identical regardless of shared-font cache reuse.
 *   4. `PAYSLIP_PDF_FONT` overrides use a separate cache entry (never collide
 *      with the already-cached default font).
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createHash } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import PDFKit from 'pdfkit';
import { rupeesToPaise as R } from '@hrms/money';
import type { PayrollLine, PayrollResult } from '@hrms/payroll-engine';
import { buildPayslipModel, type PayslipInput } from '../src/model.js';
import { renderPayslipPdf, renderProtectedPayslipPdf } from '../src/pdf.js';
import { encryptedPdfOpens } from '../src/security.js';

const TEST_USER_PASSWORD = ['arch', '9K2m', '7Qx4', 'W8pz'].join('-');
const TEST_OWNER_PASSWORD = ['ownr', '5Ht8', '2Lp6', 'N3vR'].join('-');

afterEach(() => {
  vi.restoreAllMocks();
  delete process.env.PAYSLIP_PDF_FONT;
});

function line(code: string, name: string, kind: PayrollLine['kind'], amount: string): PayrollLine {
  return { code, name, kind, amountPaise: R(amount), trace: { rule: 'archive-budget-fixture' } };
}

/** Rich 7-earning / 4-deduction payslip with LOP and multi-line company address (2 pages). */
function richModel(index: number) {
  const result: PayrollResult = {
    employeeId: `emp-budget-${index}`,
    employeeCode: `ARC${String(index + 1).padStart(3, '0')}`,
    lines: [
      line('BASIC', 'Basic + DA', 'EARNING', '42000'),
      line('HRA', 'House Rent Allowance', 'EARNING', '16800'),
      line('CONV', 'Conveyance Allowance', 'EARNING', '1600'),
      line('MED', 'Medical Allowance', 'EARNING', '1250'),
      line('SPEC', 'Special Allowance', 'EARNING', '11250'),
      line('ATT', 'Attendance Bonus', 'EARNING', '500'),
      line('OTHER', 'Other Taxable Allowance', 'EARNING', '900'),
      line('PF_EMP', 'Provident Fund (Employee)', 'DEDUCTION', '1800'),
      line('ESI_EMP', 'ESI (Employee)', 'DEDUCTION', '512'),
      line('PT', 'Professional Tax', 'DEDUCTION', '200'),
      line('TDS', 'Income Tax (TDS)', 'DEDUCTION', '1250'),
      line('PF_ER', 'Provident Fund (Employer)', 'EMPLOYER', '1800'),
      line('ESI_ER', 'ESI (Employer)', 'EMPLOYER', '2496'),
      line('LWF_ER', 'Labour Welfare Fund (Employer)', 'EMPLOYER', '10'),
      line('LOP', 'Loss of Pay Impact', 'INFORMATIONAL', '2400'),
    ],
    grossPaise: R('71800'),
    employeeDeductionsPaise: R('3762'),
    netPaise: R('68038'),
    employerContributionsPaise: R('4306'),
    lopImpactPaise: R('2400'),
    payableDays: '29',
    lopDays: '1',
    factor: '0.9667',
    statutoryWagesPaise: R('42000'),
    paymentWagesPaise: R('71800'),
    wageAddBackPaise: R('0'),
    rulePackVersions: { PF: '2026.2', ESI: '2026.1', PT: '2026.3', TDS: '2026.4' },
    engineVersion: '1.0.0',
    inputHash: `in-${index}`,
    outputHash: `out-${index}`,
    exceptions: [],
  };
  const input: PayslipInput = {
    employee: {
      employeeCode: result.employeeCode,
      fullName: `Synthetic Employee ${String(index + 1).padStart(3, '0')}`,
      designation: 'Production Supervisor Grade II',
      department: 'Manufacturing Operations',
      location: 'Bengaluru - Peenya Industrial Area',
      dateOfJoining: '2021-06-15',
      bankAccountLast4: String(1000 + (index % 9000)),
    },
    period: {
      year: 2026,
      month: 12,
      label: 'December 2026',
      periodStart: '2026-12-01',
      periodEnd: '2026-12-31',
    },
    company: {
      name: 'Pragati Industrial Services Pvt Ltd',
      addressLines: ['Plot 42, 4th Phase, Peenya Industrial Area', 'Bengaluru, Karnataka 560058'],
      gstin: '29ABCDE1234F1Z5',
      pan: 'ABCDE1234F',
      pfCode: 'KN/BNG/0001234',
      esiCode: '53000123450000101',
    },
    result,
    rulePackVersions: { PF: '2026.2', ESI: '2026.1', PT: '2026.3', TDS: '2026.4' },
  };
  return buildPayslipModel(input);
}

function spyRegisteredFonts(): { regular: unknown[]; bold: unknown[] } {
  const proto = (
    PDFKit as unknown as {
      prototype: { registerFont: (name: string, src: unknown, family?: string) => unknown };
    }
  ).prototype;
  const spy = vi.spyOn(proto, 'registerFont');
  return {
    get regular() {
      return spy.mock.calls.filter(([name]) => name === 'payslip').map(([, src]) => src);
    },
    get bold() {
      return spy.mock.calls.filter(([name]) => name === 'payslip-bold').map(([, src]) => src);
    },
  };
}

describe('process-wide parsed font cache for payslip PDFs', () => {
  it('passes an already-parsed fontkit font (never raw TTF bytes) and reuses the exact same instance across PDFs', async () => {
    const spy = spyRegisteredFonts();
    for (let i = 0; i < 12; i++) {
      const doc = await renderProtectedPayslipPdf(richModel(i), {
        userPassword: TEST_USER_PASSWORD,
        ownerPassword: TEST_OWNER_PASSWORD,
      });
      expect(doc.protected).toBe(true);
      expect(doc.bytes.subarray(0, 5).toString('latin1')).toBe('%PDF-');
      expect(encryptedPdfOpens(doc.bytes, TEST_USER_PASSWORD)).toBe(true);
    }

    expect(spy.regular.length).toBe(12);
    expect(spy.bold.length).toBe(12);
    for (const f of [...spy.regular, ...spy.bold]) {
      expect(Buffer.isBuffer(f)).toBe(false);
      expect(typeof (f as { layout?: unknown })?.layout).toBe('function');
    }
    // Identity: every PDF shares the ONE process-cached parsed font per face.
    expect(new Set(spy.regular).size).toBe(1);
    expect(new Set(spy.bold).size).toBe(1);
    expect(spy.regular[0]).not.toBe(spy.bold[0]);
  }, 60_000);

  it('keeps plain PDF output byte-identical regardless of shared-font cache reuse', async () => {
    const a = richModel(101);
    const b = richModel(102);
    const firstA = await renderPayslipPdf(a);
    await renderPayslipPdf(b);
    const secondA = await renderPayslipPdf(a);
    expect(createHash('sha256').update(firstA).digest('hex')).toBe(
      createHash('sha256').update(secondA).digest('hex'),
    );
  });

  it('uses a distinct cache entry for PAYSLIP_PDF_FONT overrides instead of colliding with default font', async () => {
    const model = richModel(201);
    const defaultPdf = await renderPayslipPdf(model);

    // Point the override at the bold asset so its glyphs/metrics are observably different.
    const boldPath = fileURLToPath(new URL('../assets/NotoSans-Bold.ttf', import.meta.url));
    process.env.PAYSLIP_PDF_FONT = boldPath;
    const overridePdf = await renderPayslipPdf(model);
    expect(overridePdf.equals(defaultPdf)).toBe(false);

    // Unsetting override must return to the cached default font and exact default bytes.
    delete process.env.PAYSLIP_PDF_FONT;
    const restoredPdf = await renderPayslipPdf(model);
    expect(restoredPdf.equals(defaultPdf)).toBe(true);
  });
});
