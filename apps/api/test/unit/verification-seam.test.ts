/**
 * THE VERIFICATION SEAM, at the type level and at the property level.
 *
 * Three locks, and this file proves the first two:
 *
 *   1. TYPE LEVEL. The `VERIFIED` outcome carries a provider id, a provider
 *      reference, a method, a timestamp and an evidence reference. A stub
 *      that returns `{ status: 'VERIFIED' }` does not satisfy the interface -
 *      the compiler refuses it, and the `@ts-expect-error` below FAILS THE
 *      TYPE CHECK if that ever stops being true. The lock cannot rot.
 *   2. DATABASE. (Proved in the integration test and in the isolation proof:
 *      the CHECK constraint refuses a VERIFIED row without a provider id.)
 *   3. UI. (Proved in apps/web/test/verification-badge.test.ts.)
 *
 * The noop verifier verifies nothing, for any input, and says so.
 */
import { describe, expect, it } from 'vitest';
// `import fc from 'fast-check'` is undefined at run time. Namespace import it.
import * as fc from 'fast-check';
import {
  NO_VERIFIER_ANSWER,
  NoopVerifier,
} from '../../src/verification/noop-verifier.js';
import type {
  IdentityVerificationRequest,
  IdentityVerifier,
} from '../../src/verification/identity-verifier.js';
import {
  checkIdentifierFormat,
  identifierMatchKey,
  maskIdentifier,
  normalizeIdentifier,
} from '../../src/documents/identifier-match.js';
import { computeGates } from '../../src/documents/documents.service.js';
import {
  DOCUMENTS_PREFIX,
  PAYSLIP_PREFIX,
  tenantObjectKey,
  payslipObjectKey,
} from '../../src/release/s3-document-store.js';
import { documentNameFromKey, documentObjectName, safeFileName } from '../../src/documents/document-storage.js';

const TENANT_A = '11111111-1111-4111-8111-111111111111';
const TENANT_B = '99999999-9999-4999-8999-999999999999';
const EMPLOYEE = '22222222-2222-4222-8222-222222222222';
const DOCUMENT = '33333333-3333-4333-8333-333333333333';

describe('the type level lock', () => {
  it('a stub that returns VERIFIED without a provider id does not satisfy the interface', () => {
    // If the interface ever stopped requiring the provider id, the
    // `@ts-expect-error` would become unused and the type check would fail.
    const badStub: IdentityVerifier = {
      providerId: 'stub',
      supports: [],
      // @ts-expect-error a VERIFIED outcome without a provider id is not an IdentityVerifier
      verify: async () => ({ status: 'VERIFIED' }),
    };
    expect(badStub.providerId).toBe('stub');
  });

  it('the noop verifier has no field that could hold a result', () => {
    const verifier = new NoopVerifier();
    expect(verifier.providerId).toBe('none');
    expect(verifier.supports).toEqual([]);
    // No client, no credentials, no result: the object has no other state.
    expect(Object.keys(verifier)).toEqual(['providerId', 'supports']);
  });
});

describe('the noop verifier', () => {
  it('never returns VERIFIED, for any request', async () => {
    const verifier = new NoopVerifier();
    const requestArbitrary: fc.Arbitrary<IdentityVerificationRequest> = fc.record({
      tenantId: fc.uuid(),
      employeeId: fc.uuid(),
      documentId: fc.uuid(),
      documentType: fc.constantFrom('AADHAAR' as const, 'PAN' as const),
      identifier: fc.option(
        fc.record({ kind: fc.constantFrom('AADHAAR' as const, 'PAN' as const), value: fc.string() }),
        { nil: null },
      ),
      documentObject: fc.record({ key: fc.string(), sha256: fc.string(), contentType: fc.string() }),
      consentRef: fc.string(),
    });
    await fc.assert(
      fc.asyncProperty(requestArbitrary, async (request: IdentityVerificationRequest) => {
        const outcome = await verifier.verify(request);
        expect(outcome.status).toBe('NOT_VERIFIED');
        expect(outcome).toEqual(NO_VERIFIER_ANSWER);
        // The reason is always the same one: no verifier is configured.
        expect(outcome.reason).toBe('NO_VERIFIER_CONFIGURED');
      }),
      { numRuns: 50 },
    );
  });
});

describe('the identifier', () => {
  it('masks, and never returns the number', () => {
    expect(maskIdentifier('AADHAAR', '1234 5678 9012')).toBe('XXXX XXXX 9012');
    expect(maskIdentifier('AADHAAR', '123456789012')).toBe('XXXX XXXX 9012');
    expect(maskIdentifier('PAN', 'ABCDE1234F')).toBe('XXXXX1234F');
    expect(maskIdentifier('PAN', 'abcde1234f')).toBe('XXXXX1234F');
    // The masked form carries no part of the number but the last four.
    expect(maskIdentifier('AADHAAR', '1234 5678 9012')).not.toContain('1234');
  });

  it('produces the same match key for the same number, and a different one for a different kind', () => {
    expect(identifierMatchKey('AADHAAR', '1234 5678 9012')).toBe(identifierMatchKey('AADHAAR', '123456789012'));
    expect(identifierMatchKey('AADHAAR', '123456789012')).not.toBe(identifierMatchKey('PAN', '123456789012'));
    expect(identifierMatchKey('AADHAAR', '123456789012')).not.toBe(identifierMatchKey('AADHAAR', '123456789013'));
    // A keyed digest, not the number.
    expect(identifierMatchKey('AADHAAR', '123456789012')).not.toContain('9012');
  });

  it('normalises before it matches', () => {
    expect(normalizeIdentifier('AADHAAR', '1234 5678 9012')).toBe('123456789012');
    expect(normalizeIdentifier('PAN', ' abcde1234f ')).toBe('ABCDE1234F');
  });

  it('checks the SHAPE and says nothing more', () => {
    expect(checkIdentifierFormat('AADHAAR', '1234 5678 9012')).toBe('WELL_FORMED');
    expect(checkIdentifierFormat('AADHAAR', '12345678901')).toBe('MALFORMED');
    expect(checkIdentifierFormat('AADHAAR', '12345678901a')).toBe('MALFORMED');
    expect(checkIdentifierFormat('PAN', 'ABCDE1234F')).toBe('WELL_FORMED');
    expect(checkIdentifierFormat('PAN', 'ABCD1234F')).toBe('MALFORMED');
    expect(checkIdentifierFormat('PAN', '1234567890')).toBe('MALFORMED');
  });
});

describe('the object key', () => {
  it('is built from the tenant and the prefix', () => {
    expect(tenantObjectKey(TENANT_A, DOCUMENTS_PREFIX, 'a.pdf')).toBe(`documents/${TENANT_A}/a.pdf`);
    // The payslip path is unchanged: the same builder, the same result.
    expect(payslipObjectKey(TENANT_A, 'a.pdf')).toBe(`payslips/${TENANT_A}/a.pdf`);
    expect(PAYSLIP_PREFIX).toBe('payslips/');
  });

  it('refuses a prefix that could climb out, and a name that could', () => {
    expect(() => tenantObjectKey(TENANT_A, '../', 'a.pdf')).toThrow(/invalid object prefix/);
    expect(() => tenantObjectKey(TENANT_A, 'documents', 'a.pdf')).toThrow(/invalid object prefix/);
    expect(() => tenantObjectKey(TENANT_A, DOCUMENTS_PREFIX, '../other/a.pdf')).toThrow(/relative segment/);
    expect(() => tenantObjectKey(TENANT_A, DOCUMENTS_PREFIX, '/etc/passwd')).toThrow(/absolute/);
    expect(() => tenantObjectKey(`${TENANT_A}/../${TENANT_B}`, DOCUMENTS_PREFIX, 'a.pdf')).toThrow(/invalid tenant id/);
  });

  it('names the employee and the document, and reads a key back only in its own tenant', () => {
    expect(documentObjectName(EMPLOYEE, DOCUMENT, 'aadhaar.pdf')).toBe(`${EMPLOYEE}/${DOCUMENT}/aadhaar.pdf`);
    const key = tenantObjectKey(TENANT_A, DOCUMENTS_PREFIX, `${EMPLOYEE}/${DOCUMENT}/aadhaar.pdf`);
    expect(key).toBe(`documents/${TENANT_A}/${EMPLOYEE}/${DOCUMENT}/aadhaar.pdf`);
    expect(documentNameFromKey(TENANT_A, key)).toBe(`${EMPLOYEE}/${DOCUMENT}/aadhaar.pdf`);
    // Another tenant's key is refused, not read.
    expect(() => documentNameFromKey(TENANT_B, key)).toThrow(/does not belong to this tenant/);
  });

  it('strips a file name of everything dangerous', () => {
    expect(safeFileName('../../etc/passwd')).toBe('passwd');
    expect(safeFileName('aadhaar (1).pdf')).toBe('aadhaar_1_.pdf');
    expect(() => safeFileName('..')).toThrow(/file name is missing/);
  });
});

describe('the three gates', () => {
  it('answers three different questions', () => {
    const gates = computeGates(
      [
        { document_type: 'AADHAAR', required: true },
        { document_type: 'PAN', required: true },
      ],
      [{ document_type: 'AADHAAR', status: 'UPLOADED', verification_status: 'NOT_VERIFIED' }],
      { providerId: 'none' },
    );
    expect(gates.presence.complete).toBe(false);
    expect(gates.presence.missing).toEqual(['PAN']);
    expect(gates.verification.state).toBe('NOT_VERIFIED');
    expect(gates.verification.available).toBe(false);
    expect(gates.processing.allowed).toBe(false);
    expect(gates.processing.identityVerified).toBe(false);
  });

  it('never reports the identity as verified because the files are there', () => {
    const gates = computeGates(
      [{ document_type: 'AADHAAR', required: true }],
      [{ document_type: 'AADHAAR', status: 'UPLOADED', verification_status: 'NOT_VERIFIED' }],
      { providerId: 'none' },
    );
    expect(gates.presence.complete).toBe(true);
    expect(gates.verification.state).toBe('NOT_VERIFIED');
    expect(gates.verification.available).toBe(false);
    expect(gates.processing.allowed).toBe(true);
    expect(gates.processing.identityVerified).toBe(false);
    expect(gates.processing.reason).toMatch(/not an identity verification/i);
  });

  it('reports a verified identity only when a provider named it', () => {
    const gates = computeGates(
      [{ document_type: 'AADHAAR', required: true }],
      [
        {
          document_type: 'AADHAAR',
          status: 'UPLOADED',
          verification_status: 'VERIFIED',
          provider_id: 'some-provider',
          verified_at: '2026-12-21T00:00:00Z',
        },
      ],
      { providerId: 'some-provider' },
    );
    expect(gates.verification.state).toBe('VERIFIED');
    expect(gates.verification.providerId).toBe('some-provider');
    expect(gates.processing.identityVerified).toBe(true);
  });

  it('does not believe a VERIFIED row that names no provider', () => {
    const gates = computeGates(
      [{ document_type: 'AADHAAR', required: true }],
      [
        {
          document_type: 'AADHAAR',
          status: 'UPLOADED',
          verification_status: 'VERIFIED',
          provider_id: 'none',
          verified_at: '2026-12-21T00:00:00Z',
        },
      ],
      { providerId: 'some-provider' },
    );
    expect(gates.verification.state).not.toBe('VERIFIED');
    expect(gates.processing.identityVerified).toBe(false);
  });
});
