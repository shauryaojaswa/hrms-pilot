/**
 * THE DEFAULT ADAPTER (design §4.2).
 *
 * It verifies nothing, and it says so.
 *
 * There is no free way to check that an Aadhaar or a PAN is genuine: a
 * licensed KUA/AUA/Sub-KUA with a law-backed purpose, or offline verification
 * through the Authority's own channel, is what that takes (design §5(b)), and
 * the owner is researching the providers separately. Until one is chosen -
 * and until one is licensed - the only honest answer for every document is
 * "not verified".
 *
 * THE SHAPE IS THE POINT (design §4.4, lock 1 - the TYPE level)
 *
 *   * it has no field that could hold a result;
 *   * it has no network client and no credentials;
 *   * its return type is NARROWER than the interface's, so it cannot return
 *     VERIFIED or PENDING even if this file were edited to try;
 *   * `providerId` is 'none', which the database refuses to accept as a
 *     provider on any document row and on any evidence row.
 *
 * It is the only adapter in the tree.
 */
import type {
  IdentityVerificationRequest,
  IdentityVerifier,
  VerificationOutcome,
} from './identity-verifier.js';

/**
 * The one answer this adapter can give.
 *
 * It is a CONSTANT, not a branch: there is no input - a request, a
 * document, a tenant, an identifier - that changes it. A property test
 * asserts that (apps/api/test/unit/verification-seam.test.ts).
 */
export const NO_VERIFIER_ANSWER = {
  status: 'NOT_VERIFIED',
  reason: 'NO_VERIFIER_CONFIGURED',
} as const;

export class NoopVerifier implements IdentityVerifier {
  readonly providerId = 'none';
  /** It supports nothing, because it verifies nothing. */
  readonly supports = [] as const;

  async verify(_request?: IdentityVerificationRequest): Promise<typeof NO_VERIFIER_ANSWER> {
    return NO_VERIFIER_ANSWER;
  }
}

/**
 * The outcome the noop returns, typed as the interface's outcome.
 *
 * This exists so that a caller can hold the noop as an `IdentityVerifier`
 * and still see that the only possible answer is NOT_VERIFIED.
 */
export type NoopOutcome = Extract<VerificationOutcome, { status: 'NOT_VERIFIED' }>;
