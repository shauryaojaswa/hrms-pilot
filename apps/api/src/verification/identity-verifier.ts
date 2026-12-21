/**
 * THE VERIFICATION SEAM (design §4.1).
 *
 * This file is an INTERFACE, not an implementation. It names what a licensed
 * identity provider would have to be able to do, and nothing more.
 *
 * There is no provider in this repository. There is no API to call, no
 * credential, no endpoint, and no contract with anyone. The owner is
 * researching the licensed providers separately (design §5(b)), and until one
 * is chosen nothing in this file may be used to claim that a document was
 * verified.
 *
 * THE ONE RULE (design §4.4, lock 1 - the TYPE level)
 *
 * The `VERIFIED` outcome carries a provider id, a provider reference, a
 * method, a timestamp and an evidence reference. A stub that returns
 * `{ status: 'VERIFIED' }` therefore does not satisfy this interface: the
 * compiler refuses it. The only adapter in the tree (NoopVerifier) has no
 * provider id and returns a constant, so it cannot construct this outcome
 * either.
 *
 * A format check is NOT a verification. A regex, a checksum, the fourth
 * character of a PAN - those say "the number could exist", never "this is the
 * person who uploaded it" (design §2.3.1). The format check lives in its own
 * field, `format_check`, and never moves `verification_status`.
 */
export type VerifiableDocument = 'AADHAAR' | 'PAN';

export interface IdentityVerificationRequest {
  tenantId: string;
  employeeId: string;
  documentId: string;
  documentType: VerifiableDocument;
  /**
   * The identifier to check - ONLY if the tenant stored it, and only after a
   * recorded consent/purpose.
   *
   * The vault does not store the clear number (design §5(b)): it stores the
   * masked display form and a keyed match key. So this is `null` unless a
   * future licensed provider's flow requires the value itself, and the
   * consent reference is part of the request type so it cannot be forgotten.
   */
  identifier: { kind: VerifiableDocument; value: string } | null;
  documentObject: { key: string; sha256: string; contentType: string };
  consentRef: string;
}

/**
 * What a verifier answers.
 *
 * `NOT_VERIFIED` is the default and the only answer the tree can produce
 * today. Every other answer needs a provider id - and the database refuses a
 * `VERIFIED` row that does not carry one (design §4.4, lock 2).
 */
export type VerificationOutcome =
  | { status: 'NOT_VERIFIED'; reason: 'NO_VERIFIER_CONFIGURED' | 'UNSUPPORTED_DOCUMENT_TYPE' }
  | { status: 'PENDING'; providerRef: string }
  | {
      status: 'VERIFIED';
      providerId: string;
      providerRef: string;
      method: string;
      verifiedAt: string;
      evidenceRef: string;
    }
  | { status: 'FAILED'; providerId: string; reason: string }
  | { status: 'INCONCLUSIVE'; providerId: string; reason: string };

export interface IdentityVerifier {
  /** 'none' for the default. A VERIFIED outcome cannot name it (the DB refuses). */
  readonly providerId: string;
  readonly supports: ReadonlyArray<VerifiableDocument>;
  verify(request: IdentityVerificationRequest): Promise<VerificationOutcome>;
  /** For async providers; the default never has a reference to poll. */
  poll?(providerRef: string): Promise<VerificationOutcome>;
}
