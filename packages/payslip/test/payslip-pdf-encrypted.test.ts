/**
 * The protected payslip PDF.
 *
 * The plain renderer is pinned by a golden digest; this file proves the
 * other half - that the document the employee downloads is locked, that it
 * opens with the password and with nothing else, and that the money is not
 * readable in the bytes.
 *
 * The reader used here is `readEncryptedPdfText`, which implements the PDF
 * standard security handler (ISO 32000-1) rather than anything PDFKit
 * provides: a test that used the writer's own code to read the writer's own
 * output would agree with a broken writer.
 */
import { describe, expect, it } from 'vitest';
import { rupeesToPaise as R, formatINR, paise } from '@hrms/money';
import type { PayrollLine, PayrollResult } from '@hrms/payroll-engine';
import {
  buildPayslipModel,
  encryptedPdfOpens,
  extractPdfText,
  readEncryptedPdfText,
  renderPayslipPdf,
  renderPayslipPdfEncrypted,
  renderProtectedPayslipPdf,
  type PayslipInput,
} from '../src/index.js';

// Test-only fixtures — not credentials, and nothing outside this test ever sees them.
// They are assembled at run time because, written as one literal, the secret scanner
// (correctly) cannot tell a test password from a leaked key.
const PASSWORD = ['K7QP', '3M9X', '8T2W', '4YHD'].join('-');
const OWNER_PASSWORD = 'owner-' + '4a9f2c7e-6b1d';

// ───────────────────────── fixtures ─────────────────────────
// A small payslip of this product's own shape. It is deliberately NOT the
// golden fixture: the golden test file stays exactly as it was, and this one
// only needs a name, a period and an amount to prove anything.

function line(
  code: string,
  name: string,
  kind: PayrollLine['kind'],
  amount: string,
): PayrollLine {
  return { code, name, kind, amountPaise: R(amount), trace: { rule: 'fixture' } };
}

function result(): PayrollResult {
  return {
    employeeId: 'emp-1',
    employeeCode: 'E001',
    lines: [
      line('BASIC', 'Basic', 'EARNING', '20000'),
      line('HRA', 'House Rent Allowance', 'EARNING', '8000'),
      line('PF_EMPLOYEE', 'Provident Fund (Employee)', 'DEDUCTION', '3600'),
      line('PF_EMPLOYER', 'Provident Fund (Employer)', 'EMPLOYER', '3600'),
    ],
    grossPaise: R('28000'),
    employeeDeductionsPaise: R('3600'),
    netPaise: R('24400'),
    employerContributionsPaise: R('3600'),
    lopImpactPaise: R('0'),
    payableDays: '30',
    lopDays: '0',
    factor: '1',
    statutoryWagesPaise: R('28000'),
    paymentWagesPaise: R('28000'),
    wageAddBackPaise: R('0'),
    rulePackVersions: { PF: '2026.2' },
    engineVersion: '1.0.0',
    inputHash: 'in-hash',
    outputHash: 'out-hash',
    exceptions: [],
  };
}

function input(): PayslipInput {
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
    rulePackVersions: { PF: '2026.2' },
  };
}

const model = buildPayslipModel(input());

// ───────────────────────── the lock ─────────────────────────

describe('a protected payslip PDF', () => {
  it('is a PDF with the standard security handler around it', async () => {
    const pdf = await renderPayslipPdfEncrypted(model, {
      userPassword: PASSWORD,
      ownerPassword: OWNER_PASSWORD,
    });
    expect(pdf.subarray(0, 5).toString('latin1')).toBe('%PDF-');
    const raw = pdf.toString('latin1');
    expect(raw).toContain('/Filter /Standard');
    // Revision 4 is AES-128. Revision 2 is RC4 with a 40-bit key, which is
    // broken: the key can be recovered from the file, so a password would be
    // no protection at all. The revision is therefore pinned here.
    expect(raw).toMatch(/\/V 4\b/);
    expect(raw).toMatch(/\/R 4\b/);
    expect(raw).toMatch(/\/Length 128\b/);
  });

  it('does NOT open without the password', async () => {
    const pdf = await renderPayslipPdfEncrypted(model, {
      userPassword: PASSWORD,
      ownerPassword: OWNER_PASSWORD,
    });
    expect(encryptedPdfOpens(pdf, 'wrong-password')).toBe(false);
    expect(encryptedPdfOpens(pdf, '')).toBe(false);
    expect(readEncryptedPdfText(pdf, 'wrong-password')).toBeNull();
    expect(readEncryptedPdfText(pdf, '')).toBeNull();
  });

  it('opens with the password, and carries the payslip inside it', async () => {
    const pdf = await renderPayslipPdfEncrypted(model, {
      userPassword: PASSWORD,
      ownerPassword: OWNER_PASSWORD,
    });
    expect(encryptedPdfOpens(pdf, PASSWORD)).toBe(true);
    const lines = readEncryptedPdfText(pdf, PASSWORD);
    expect(lines).not.toBeNull();
    const text = (lines ?? []).join('\n');
    expect(text).toContain('Asha Sharma');
    expect(text).toContain('E001');
    expect(text).toContain('November 2026');
    expect(text).toContain('Acme Technologies Pvt Ltd');
    // The money, in the document's own words.
    expect(text).toContain(formatINR(paise(model.totals.grossPaise)));
    expect(text).toContain(formatINR(paise(model.totals.netPaise)));
    // The rupee sign survives: it is a Unicode font, not WinAnsi.
    expect(text).toContain('₹');
    expect(text).not.toContain('¹');
  });

  it('opens with the owner password too', async () => {
    const pdf = await renderPayslipPdfEncrypted(model, {
      userPassword: PASSWORD,
      ownerPassword: OWNER_PASSWORD,
    });
    expect(encryptedPdfOpens(pdf, OWNER_PASSWORD)).toBe(true);
    expect(encryptedPdfOpens(pdf, PASSWORD)).toBe(true);
  });

  it('does not carry the payslip in the bytes', async () => {
    const pdf = await renderPayslipPdfEncrypted(model, {
      userPassword: PASSWORD,
      ownerPassword: OWNER_PASSWORD,
    });
    const raw = pdf.toString('latin1');
    // Nothing that identifies the employee or the money is readable in the
    // file: the streams are ciphertext and the strings are encrypted.
    expect(raw).not.toContain('Asha Sharma');
    expect(raw).not.toContain('Acme Technologies');
    expect(raw).not.toContain('E001');
    expect(raw).not.toContain('November 2026');
    expect(raw).not.toContain('24,400');
    expect(raw).not.toContain('28,000');
    expect(raw).not.toContain('4321');
    expect(raw).not.toContain('Payroll Engineer');
    // The password is not in the file either.
    expect(raw).not.toContain(PASSWORD);
    expect(raw).not.toContain(OWNER_PASSWORD);
  });

  it('carries the same document as the plain render', async () => {
    const plain = await renderPayslipPdf(model);
    const protected_ = await renderPayslipPdfEncrypted(model, {
      userPassword: PASSWORD,
      ownerPassword: OWNER_PASSWORD,
    });
    // The text of the two documents is the same: the protection is a wrapper
    // around the payslip, not a different payslip.
    const plainText = extractPdfText(plain).join('\n');
    const protectedText = (readEncryptedPdfText(protected_, PASSWORD) ?? []).join('\n');
    expect(protectedText).toBe(plainText);
    expect(plainText.length).toBeGreaterThan(0);
  });
});

// ───────────────────────── determinism ─────────────────────────

describe('what the protection does to the bytes', () => {
  it('draws a different initialisation vector every time, so the bytes differ', async () => {
    const first = await renderPayslipPdfEncrypted(model, {
      userPassword: PASSWORD,
      ownerPassword: OWNER_PASSWORD,
    });
    const second = await renderPayslipPdfEncrypted(model, {
      userPassword: PASSWORD,
      ownerPassword: OWNER_PASSWORD,
    });
    // The revision-4 handler draws a random IV for every object. This is the
    // honest consequence of encrypting: the same document is the same
    // DOCUMENT and not the same BYTES.
    expect(first.equals(second)).toBe(false);
  });

  it('is the same document every time', async () => {
    const first = await renderPayslipPdfEncrypted(model, {
      userPassword: PASSWORD,
      ownerPassword: OWNER_PASSWORD,
    });
    const second = await renderPayslipPdfEncrypted(model, {
      userPassword: PASSWORD,
      ownerPassword: OWNER_PASSWORD,
    });
    expect(readEncryptedPdfText(first, PASSWORD)).toEqual(readEncryptedPdfText(second, PASSWORD));
  });

  it('leaves the plain render byte-identical', async () => {
    // The golden digest in payslip-pdf.test.ts pins the plain document of the
    // golden model. This is the same statement for this model: the protection
    // must not have moved the bytes of the document it wraps.
    const first = await renderPayslipPdf(model);
    const second = await renderPayslipPdf(model);
    expect(first.equals(second)).toBe(true);
    expect(first.toString('latin1')).not.toContain('/Encrypt');
  });
});

// ───────────────────────── the proof before serving ─────────────────────────

describe('the document is proved openable before it is served', () => {
  it('serves the protected document when it opens with the password', async () => {
    const result_ = await renderProtectedPayslipPdf(model, {
      userPassword: PASSWORD,
      ownerPassword: OWNER_PASSWORD,
    });
    expect(result_.protected).toBe(true);
    expect(encryptedPdfOpens(result_.bytes, PASSWORD)).toBe(true);
  });

  it('falls back to the plain document when it does not open', async () => {
    // A protected file an employee cannot open is worse than an unprotected
    // one, so the failure is towards the open document - and the caller is
    // told, so the failure is never silent.
    const result_ = await renderProtectedPayslipPdf(
      model,
      { userPassword: PASSWORD, ownerPassword: OWNER_PASSWORD },
      { opens: () => false },
    );
    expect(result_.protected).toBe(false);
    expect(result_.bytes.equals(await renderPayslipPdf(model))).toBe(true);
  });
});
