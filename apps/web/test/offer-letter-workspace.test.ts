/**
 * THE OFFER LETTER WORKSPACE'S REAL LIFECYCLE.
 *
 * Pins the rules grounded in the letters backend:
 *   1. statuses are GENERATED -> ACKNOWLEDGED (ESIGNED only with a provider);
 *      "Generated" is waiting, never success;
 *   2. the lifecycle strip has only salary-in-force -> letter generated ->
 *      available in the employee portal -> employee acceptance; there is no
 *      sent / email delivered / viewed stage;
 *   3. the salary version in force is the open-ended one with the latest
 *      validFrom (matching the API's valid_to IS NULL ORDER BY valid_from DESC);
 *   4. bytes and digests format honestly.
 */
import { describe, expect, it } from 'vitest';
import {
  formatBytes,
  letterStatusView,
  offerLetterLifecycle,
  salaryVersionInForce,
  shortDigest,
  sortLetters,
  type OfferLetter,
} from '../src/app/employees/_components/offer-letter';

function letter(over: Partial<OfferLetter> = {}): OfferLetter {
  return {
    id: 'l1',
    tenantId: 't1',
    employeeId: 'e1',
    kind: 'OFFER',
    letterNumber: 'OFF-20261230-ABCDEF12',
    salaryVersionId: 'sv1',
    content: null,
    contentSha256: 'a'.repeat(64),
    renderSha256: 'b'.repeat(64),
    objectKey: 'letters/t/e/l.pdf',
    fileName: 'offer-letter.pdf',
    sizeBytes: '48211',
    status: 'GENERATED',
    signatureMethod: 'sha256',
    signatureDigest: 'c'.repeat(64),
    signatureSignerId: 'u1',
    signatureSignerRole: 'hr.write',
    signatureSignedAt: '2026-12-30T10:00:00.000Z',
    signatureLabel: 'Electronically signed - tamper-evident record',
    signatureDisclaimer: 'This is a tamper-evident digest, not a signature.',
    providerId: null,
    providerRef: null,
    generatedBy: 'u1',
    generatedAt: '2026-12-30T10:00:00.000Z',
    acceptedAt: null,
    ...over,
  };
}

const salary = {
  id: 'sv1',
  ctcPaise: '6000000',
  validFrom: '2026-01-01',
  validTo: null,
};

describe('letter status words', () => {
  it('GENERATED is waiting for acceptance, not success', () => {
    const view = letterStatusView('GENERATED');
    expect(view.tone).toBe('warning');
    expect(view.label).toMatch(/waiting for acceptance/i);
  });

  it('ACKNOWLEDGED is accepted', () => {
    expect(letterStatusView('ACKNOWLEDGED')).toEqual({ label: 'Accepted', tone: 'success' });
    expect(letterStatusView('ESIGNED').tone).toBe('warning');
  });
});

describe('the real lifecycle strip', () => {
  it('with no salary and no letter: salary is blocked and nothing claims to be released', () => {
    const steps = offerLetterLifecycle(null, null);
    expect(steps.map((step) => step.key)).toEqual(['salary', 'letter', 'portal', 'acceptance']);
    expect(steps[0]?.state).toBe('blocked');
    expect(steps[1]?.state).toBe('next');
    expect(steps[2]?.state).toBe('next');
    expect(steps[3]?.state).toBe('next');
  });

  it('with a salary version and a GENERATED letter: portal step is done, acceptance is waiting', () => {
    const steps = offerLetterLifecycle(salary, letter());
    expect(steps[0]?.state).toBe('done');
    expect(steps[1]?.state).toBe('done');
    expect(steps[2]?.state).toBe('done');
    expect(steps[2]?.detail).toMatch(/self-service portal/i);
    expect(steps[2]?.detail).toMatch(/No email is sent/i);
    expect(steps[3]?.state).toBe('waiting');
    expect(steps.find((step) => /email delivered|sent/i.test(step.label))).toBeUndefined();
  });

  it('with an ACKNOWLEDGED letter: acceptance is done and says it is not a digital signature', () => {
    const steps = offerLetterLifecycle(
      salary,
      letter({ status: 'ACKNOWLEDGED', acceptedAt: '2026-12-31T09:00:00.000Z' }),
    );
    expect(steps[3]?.state).toBe('done');
    expect(steps[3]?.detail).toMatch(/not a digital signature/i);
  });
});

describe('compensation source and formatting', () => {
  it('picks the open-ended salary version with the latest validFrom', () => {
    const inForce = salaryVersionInForce([
      { id: 'closed', ctcPaise: '100', validFrom: '2027-01-01', validTo: '2027-12-31' },
      { id: 'old', ctcPaise: '200', validFrom: '2025-01-01', validTo: null },
      { id: 'new', ctcPaise: '300', validFrom: '2026-01-01', validTo: null },
    ]);
    expect(inForce?.id).toBe('new');
    expect(salaryVersionInForce([])).toBeNull();
    expect(
      salaryVersionInForce([{ id: 'closed', ctcPaise: '1', validFrom: '2026-01-01', validTo: '2026-12-31' }]),
    ).toBeNull();
  });

  it('sorts letters newest first and formats bytes/digests', () => {
    const older = letter({ id: 'a', generatedAt: '2026-01-01T00:00:00.000Z' });
    const newer = letter({ id: 'b', generatedAt: '2026-02-01T00:00:00.000Z' });
    expect(sortLetters([older, newer]).map((item) => item.id)).toEqual(['b', 'a']);
    expect(formatBytes('512')).toBe('512 B');
    expect(formatBytes('48211')).toBe('47.1 KB');
    expect(formatBytes(null)).toBe('—');
    expect(shortDigest('b'.repeat(64))).toBe('bbbbbbbbbbbb…');
  });
});
