/**
 * THE OFFER LETTER: the renderer, the digest and the signature.
 *
 * The properties this file proves:
 *
 *   1. the same content and the same signature produce the same BYTES - a
 *      letter is evidence, and evidence that changes when it is rendered
 *      again is not evidence;
 *   2. the amounts on the page are the amounts in the content - the
 *      renderer computes no rupee of its own;
 *   3. the signature verifies against the content it was computed over, and
 *      a letter that has been changed does NOT verify;
 *   4. the page says what the record is, and does not say what it is not.
 */
import { describe, expect, it } from 'vitest';
import { createHash } from 'node:crypto';
// The text extractor is the payslip package's, and it is part of that
// package's public API: it is the only honest round trip - asserting that
// the renderer put the right string in is not the same as proving the
// document carries it.
import { pdfText } from '@hrms/payslip';
import {
  computeLetterSignature,
  contentDigest,
  letterSignature,
  renderOfferLetterPdf,
  verifyLetterSignature,
  LETTER_SIGNATURE_DISCLAIMER,
  type OfferLetterContent,
} from '../src/index.js';

const CONTENT: OfferLetterContent = {
  kind: 'OFFER',
  letterNumber: 'OFF-2026-0001',
  issuedOn: '2026-12-21',
  company: {
    name: 'Acme Payroll Pvt Ltd',
    addressLines: ['4th Floor, Baner Road', 'Pune 411045'],
    gstin: '27AAAAA0000A1Z5',
    pan: 'AAAAA0000A',
  },
  employee: {
    employeeCode: 'E-001',
    fullName: 'Asha Rani',
    designation: 'Senior Engineer',
    department: 'Engineering',
    location: 'Pune',
    dateOfJoining: '2026-01-15',
  },
  salary: {
    versionId: '11111111-1111-4111-8111-111111111111',
    structureName: 'Standard',
    validFrom: '2026-01-01',
    annualCtcPaise: '6000000',
    monthly: [
      { code: 'BASIC', label: 'Basic Salary', kind: 'EARNING', amountPaise: '300000' },
      { code: 'HRA', label: 'House Rent Allowance', kind: 'EARNING', amountPaise: '150000' },
      { code: 'PF_EMPLOYER', label: 'Provident Fund (Employer)', kind: 'EMPLOYER', amountPaise: '36000' },
    ],
  },
  terms: [
    'Your employment is subject to the policies of the company.',
    'Statutory contributions are computed on the actual wages of each pay period.',
  ],
};

const SIGNATURE_INPUT = {
  contentSha256: contentDigest(CONTENT),
  signerId: '22222222-2222-4222-8222-222222222222',
  signerRole: 'hr.write',
  signedAt: '2026-12-21T10:00:00.000Z',
};

describe('the offer letter', () => {
  it('renders the same BYTES for the same content and signature', async () => {
    const signature = letterSignature(SIGNATURE_INPUT);
    const first = await renderOfferLetterPdf(CONTENT, signature);
    const second = await renderOfferLetterPdf(CONTENT, letterSignature(SIGNATURE_INPUT));
    expect(first.equals(second)).toBe(true);
    expect(first.subarray(0, 5).toString('latin1')).toBe('%PDF-');
    // And it is a real PDF, not an empty file.
    expect(first.byteLength).toBeGreaterThan(1000);
  });

  it('prints the amounts of the content, and computes none of its own', async () => {
    const signature = letterSignature(SIGNATURE_INPUT);
    const bytes = await renderOfferLetterPdf(CONTENT, signature);
    const text = pdfText(bytes);
    // 300000 paise is three thousand rupees; 150000 paise is fifteen
    // hundred; 36000 paise is three hundred and sixty.
    expect(text).toContain('₹3,000.00');
    expect(text).toContain('₹1,500.00');
    expect(text).toContain('₹360.00');
    // The annual cost to company: 6000000 paise is sixty thousand rupees.
    expect(text).toContain('₹60,000.00');
    // And the codes and labels of the structure.
    expect(text).toContain('BASIC');
    expect(text).toContain('House Rent Allowance');
    expect(text).toContain('E-001');
    expect(text).toContain('Asha Rani');
    // The monthly totals are the sums of the printed lines - and they are
    // sums of the CONTENT, not of anything the renderer decided.
    expect(text).toContain('₹4,500.00'); // 300000 + 150000 paise
  });

  it('says what the signature IS, and does not say what it is not', async () => {
    const signature = letterSignature(SIGNATURE_INPUT);
    const bytes = await renderOfferLetterPdf(CONTENT, signature);
    const text = pdfText(bytes);
    // The label, exactly.
    expect(text).toContain('Electronically signed - tamper-evident record');
    // Never the words that would be a claim this record cannot support.
    expect(text).not.toMatch(/digitally signed/i);
    expect(text).not.toMatch(/e-signed/i);
    // And the disclaimer is there, saying what it is not.
    expect(text).toContain('not a signature in the sense of the');
  });

  it('the signature verifies, and a CHANGED letter does not', async () => {
    const signature = letterSignature(SIGNATURE_INPUT);
    expect(verifyLetterSignature(SIGNATURE_INPUT, signature.digest)).toBe(true);

    // A letter whose amount was changed.
    const tampered: OfferLetterContent = {
      ...CONTENT,
      salary: {
        ...CONTENT.salary,
        monthly: CONTENT.salary.monthly.map((line) =>
          line.code === 'BASIC' ? { ...line, amountPaise: '900000' } : line,
        ),
      },
    };
    const tamperedDigest = contentDigest(tampered);
    expect(tamperedDigest).not.toBe(signature.contentSha256);
    expect(verifyLetterSignature({ ...SIGNATURE_INPUT, contentSha256: tamperedDigest }, signature.digest)).toBe(
      false,
    );

    // A letter whose content is untouched but whose signer was changed.
    expect(
      verifyLetterSignature({ ...SIGNATURE_INPUT, signerId: 'someone-else' }, signature.digest),
    ).toBe(false);
    // A letter whose moment was changed.
    expect(
      verifyLetterSignature({ ...SIGNATURE_INPUT, signedAt: '2026-12-22T10:00:00.000Z' }, signature.digest),
    ).toBe(false);
    // And a signature that was tampered with.
    expect(verifyLetterSignature(SIGNATURE_INPUT, `${signature.digest.slice(0, -1)}0`)).toBe(false);
  });

  it('the content digest is a digest of the CONTENT, in any key order', () => {
    const reordered: OfferLetterContent = {
      salary: CONTENT.salary,
      employee: CONTENT.employee,
      company: CONTENT.company,
      terms: CONTENT.terms,
      issuedOn: CONTENT.issuedOn,
      letterNumber: CONTENT.letterNumber,
      kind: CONTENT.kind,
    };
    expect(contentDigest(reordered)).toBe(contentDigest(CONTENT));
    expect(contentDigest(CONTENT)).toMatch(/^[0-9a-f]{64}$/);
    // And it is not the digest of something else.
    expect(contentDigest({ ...CONTENT, letterNumber: 'OFF-2026-0002' })).not.toBe(contentDigest(CONTENT));
  });

  it('the signature is computed over the content, the signer and the time - and nothing else', () => {
    const expected = createHash('sha256')
      .update(
        [
          'hrms.letter-signature.v1',
          SIGNATURE_INPUT.contentSha256,
          SIGNATURE_INPUT.signerId,
          SIGNATURE_INPUT.signerRole,
          SIGNATURE_INPUT.signedAt,
        ].join('|'),
        'utf8',
      )
      .digest('hex');
    expect(computeLetterSignature(SIGNATURE_INPUT)).toBe(expected);
  });

  it('the disclaimer says what the record is not', () => {
    expect(LETTER_SIGNATURE_DISCLAIMER).toMatch(/not a signature in the sense of the/i);
    expect(LETTER_SIGNATURE_DISCLAIMER).toMatch(/Information Technology Act/i);
    expect(LETTER_SIGNATURE_DISCLAIMER).toMatch(/No licensed signing provider/i);
  });
});
