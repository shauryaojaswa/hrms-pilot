/**
 * THE TAX CERTIFICATE AS A PDF.
 *
 * The certificate is a file an employee keeps and an employer hands to a tax
 * consultant. What the HTML rendering is held to, the PDF is held to as well:
 *
 *   1. it says UNVERIFIED at the top and carries the note;
 *   2. the signature block is a PLACEHOLDER that says in words it is not a
 *      digital signature;
 *   3. every figure in it is the model's, to the paisa;
 *   4. the same model renders the same BYTES (pinned date, uncompressed
 *      streams, embedded font), so it can be hashed and archived;
 *   5. a long declaration paginates without losing a claim or the signature.
 */
import { describe, expect, it } from 'vitest';
import { extractPdfText, pdfText } from '@hrms/payslip';
import {
  form16FileName,
  renderForm16Pdf,
  safeFileName,
  type Form16Model,
} from '../src/index.js';

function model(overrides: Partial<Form16Model> = {}): Form16Model {
  const base: Form16Model = {
    formNumber: '130',
    formLabel: 'Form 130',
    statute: 'Income-tax Act 2025',
    section: '392(1)',
    financialYear: '2026-27',
    periodFrom: '2026-04-01',
    periodTo: '2027-03-31',
    generatedOn: '2026-12-22',
    employer: {
      name: 'Window Ltd',
      entityName: 'Window Ltd',
      addressLines: ['1 Market Road', 'Pune 411001'],
      pan: 'AAAAA1111A',
      tan: 'PNEA12345C',
      gstin: null,
    },
    employee: {
      employeeCode: 'WA-1',
      fullName: 'Anita Desai',
      pan: 'CCCCC3333C',
      addressLines: ['Flat 4', 'Kothrud, Pune'],
      dateOfJoining: '2024-04-01',
      designation: 'Engineer',
    },
    declaration: {
      present: true,
      regime: 'NEW',
      regimeLabel: 'New tax regime',
      declaredOn: '2026-04-02',
      validFrom: '2026-04-01',
      childrenCount: 2,
      hraMonthlyRentPaise: '2500000',
      hraCity: 'Pune',
      claims: [{ label: 'Leave travel allowance', paise: '1200000' }],
      previousEmployerIncomePaise: '0',
      previousEmployerTdsPaise: '0',
      employerNpsPaise: '0',
    },
    quarters: [
      { label: 'Q1 (Apr - Jun)', salaryPaise: '5000000', taxablePaise: '4000000', tdsPaise: '25000' },
      { label: 'Q2 (Jul - Sep)', salaryPaise: '5000000', taxablePaise: '4000000', tdsPaise: '25000' },
      { label: 'Q3 (Oct - Dec)', salaryPaise: '5000000', taxablePaise: '4000000', tdsPaise: '25000' },
      { label: 'Q4 (Jan - Mar)', salaryPaise: '0', taxablePaise: null, tdsPaise: '0' },
    ],
    totals: { salaryPaise: '15000000', tdsPaise: '75000' },
    taxableIncomePaise: '4000000',
    ledger: {
      source: 'TDS_LEDGER',
      periods: 3,
      note: 'Figures are the 3 monthly entries the TDS ledger holds for 2026-27.',
    },
    signature: {
      status: 'NOT_SIGNED',
      providerId: 'none',
      label: 'Signature placeholder - not a digital signature',
      disclaimer: 'This block records who prepared the certificate and is NOT a digital signature.',
      signerName: 'Payroll Officer',
      signerRole: 'hr.write',
      signedAt: '2026-12-22T10:00:00.000Z',
      digest: 'abc123',
    },
    verification: {
      status: 'UNVERIFIED',
      note: 'This layout has never been validated against the Income Tax Department portal.',
    },
  };
  return { ...base, ...overrides };
}

describe('the tax certificate PDF', () => {
  it('renders the same BYTES for the same model, and they are a real PDF', async () => {
    const first = await renderForm16Pdf(model());
    const second = await renderForm16Pdf(model());
    expect(first.equals(second)).toBe(true);
    expect(first.subarray(0, 5).toString('latin1')).toBe('%PDF-');
    expect(first.byteLength).toBeGreaterThan(1000);
  });

  it('says UNVERIFIED first, and the signature block says what it is not', async () => {
    const text = pdfText(await renderForm16Pdf(model()));
    expect(text).toContain('UNVERIFIED - not a validated statutory document');
    expect(text).toContain('This layout has never been validated');
    expect(text).toContain('Signature placeholder - not a digital signature');
    expect(text).toContain('signature placeholder - no signature applied');
    expect(text).toContain('NOT a digital signature');
    expect(text).toContain('Payroll Officer');
    expect(text).toContain('Tamper-evident digest: abc123');
    // It never says "signed" in a way a reader could take for a signature.
    expect(text).not.toMatch(/digitally signed/i);
    // The UNVERIFIED banner is the first thing on the first page.
    const firstPage = extractPdfText(await renderForm16Pdf(model()))[0] ?? '';
    expect(firstPage.trimStart().startsWith('UNVERIFIED')).toBe(true);
  });

  it('carries both parts and the model figures, to the paisa', async () => {
    const text = pdfText(await renderForm16Pdf(model()));
    expect(text).toContain('Form 130');
    expect(text).toContain('Income-tax Act 2025');
    expect(text).toContain('Section 392(1)');
    // Headings are upper-cased visually in both renderings (the HTML through
    // CSS `text-transform`, the PDF in the drawn text itself).
    expect(text).toContain("PART A - EMPLOYEE'S DECLARATION");
    expect(text).toContain("PART B - EMPLOYER'S CERTIFICATE");
    expect(text).toContain('Anita Desai');
    expect(text).toContain('WA-1');
    expect(text).toContain('CCCCC3333C');
    expect(text).toContain('AAAAA1111A');
    expect(text).toContain('PNEA12345C');
    expect(text).toContain('New tax regime');
    // The claim (1200000 paise) and the rent (2500000 paise a month, Pune).
    expect(text).toContain('₹12,000.00');
    expect(text).toContain('₹25,000.00 a month (Pune)');
    // Quarterly figures, totals and the year's taxable income.
    expect(text).toContain('Q1 (Apr - Jun)');
    expect(text).toContain('₹50,000.00');
    expect(text).toContain('₹40,000.00');
    expect(text).toContain('₹250.00');
    expect(text).toContain('₹1,50,000.00');
    expect(text).toContain('₹750.00');
    expect(text).toContain('Figures are the 3 monthly entries the TDS ledger holds for 2026-27.');
    expect(text).toContain('Generated 2026-12-22');
  });

  it('says so when the employee has declared nothing', async () => {
    const text = pdfText(
      await renderForm16Pdf(
        model({
          declaration: { ...model().declaration, present: false },
        }),
      ),
    );
    expect(text).toContain('has not submitted a declaration');
    expect(text).not.toContain('Leave travel allowance');
  });

  it('paginates a long declaration without losing a claim or the signature', async () => {
    const claims = Array.from({ length: 60 }, (_, index) => ({
      label: `Declaration line ${String(index + 1).padStart(2, '0')}`,
      paise: String((index + 1) * 100000),
    }));
    const big = model({
      declaration: { ...model().declaration, claims },
      employee: {
        ...model().employee,
        addressLines: Array.from({ length: 8 }, (_, index) => `Address line ${index + 1}`),
      },
    });
    const bytes = await renderForm16Pdf(big);
    const text = pdfText(bytes);
    for (const claim of claims) expect(text).toContain(claim.label);
    // The last claim, the totals and the signature survive the pagination.
    expect(text).toContain('Declaration line 60');
    expect(text).toContain('₹1,50,000.00');
    expect(text).toContain('Signature placeholder - not a digital signature');
    expect(text).toContain('NOT a digital signature');
    // More than one page: extractPdfText returns one string per page.
    expect(extractPdfText(bytes).length).toBeGreaterThan(1);
  });

  it('names the PDF file after the form, the year and the employee code', () => {
    expect(form16FileName(model(), 'pdf')).toBe('form-130_2026-27_WA-1.pdf');
    expect(form16FileName(model(), 'html')).toBe('form-130_2026-27_WA-1.html');
    expect(form16FileName(model())).toBe('form-130_2026-27_WA-1.html');
    expect(safeFileName('a"b\r\nc.pdf')).toBe('abc.pdf');
  });
});
