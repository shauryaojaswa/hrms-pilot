/**
 * THE TAX CERTIFICATE AS A DOCUMENT.
 *
 * The certificate is a file an employee downloads and an employer hands to a
 * tax consultant. Three things must be true of it whatever else changes:
 *
 *   1. it says, in the document itself, that it is UNVERIFIED - the layout has
 *      never been validated against the Income Tax Department portal and no
 *      FVU validation has been run over this statutory family;
 *   2. the signature block is a PLACEHOLDER and says in words that it is not a
 *      digital signature;
 *   3. every word that came from a person is escaped - the document is
 *      downloaded as an attachment and opened in a browser.
 */
import { describe, expect, it } from 'vitest';
import { form16FileName, renderForm16Html, type Form16Model } from '../../src/tds/form16.model.js';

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
      tan: null,
      gstin: null,
    },
    employee: {
      employeeCode: 'WA-1',
      fullName: 'Anita Desai',
      pan: 'CCCCC3333C',
      addressLines: [],
      dateOfJoining: '2024-04-01',
      designation: null,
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
      note: 'Figures are the 3 entries the TDS ledger holds for 2026-27.',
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

describe('the tax certificate document', () => {
  it('says UNVERIFIED at the top, in the footer and in the file name', () => {
    const html = renderForm16Html(model());
    expect(html).toContain('UNVERIFIED - not a validated statutory document');
    expect(html).toContain('This layout has never been validated');
    expect(html).toContain('Tamper-evident digest: abc123');
    expect(form16FileName(model())).toBe('form-130_2026-27_WA-1.html');
  });

  it('shows a signature placeholder and says what it is not', () => {
    const html = renderForm16Html(model());
    expect(html).toContain('signature placeholder');
    expect(html).toContain('NOT a digital signature');
    expect(html).toContain('Payroll Officer');
    // It never says "signed" in a way a reader could take for a signature.
    expect(html).not.toMatch(/digitally signed/i);
  });

  it('carries both parts and the ledger figures, to the paisa', () => {
    const html = renderForm16Html(model());
    expect(html).toContain('Part A - Employee');
    expect(html).toContain('Part B - Employer');
    expect(html).toContain('₹50,000.00');
    expect(html).toContain('₹250.00');
    expect(html).toContain('Figures are the 3 entries the TDS ledger holds for 2026-27.');
  });

  it('escapes a name that carries markup', () => {
    const html = renderForm16Html(
      model({
        employee: {
          ...model().employee,
          fullName: '<script>alert(1)</script>',
        },
      }),
    );
    expect(html).not.toContain('<script>alert(1)</script>');
    expect(html).toContain('&lt;script&gt;');
  });

  it('says so when the employee has declared nothing', () => {
    const html = renderForm16Html(
      model({
        declaration: {
          ...model().declaration,
          present: false,
        },
      }),
    );
    expect(html).toContain('has not submitted a declaration');
  });
});
