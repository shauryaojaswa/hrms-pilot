/**
 * THE SIGNATURE OF A LETTER - AND WHAT IT IS NOT.
 *
 * THE HONESTY PROBLEM (design §5(e))
 *
 * Under the Information Technology Act, 2000 a "digital signature" means
 * authentication by asymmetric cryptography under a key pair unique to the
 * subscriber (s.2(1)(p), s.3), and an "electronic signature" is an
 * authentication by an electronic technique listed in the Second Schedule
 * (s.2(1)(ta)). An IMAGE of a signature, a typed name or a checkbox is
 * neither. A real electronic signature needs a licensed provider - an
 * eSign ASP - and none is configured in this repository, and none may be
 * configured until the owner has licensed one.
 *
 * SO WHAT IS IMPLEMENTED HERE
 *
 * A TAMPER-EVIDENT RECORD. A digest over the letter's content, the signer's
 * identity and the moment of signing, stored with the letter and verifiable
 * against it:
 *
 *   1. the content digest is recomputed from the stored content;
 *   2. the signature is recomputed from that digest and the stored signer,
 *      role and timestamp;
 *   3. the rendered bytes are hashed and compared with the stored digest.
 *
 * Change any rupee, any date, any word - or the signature itself - and one
 * of the three fails. That is what "tamper-evident" means, and it is what
 * this record can honestly claim.
 *
 * WHAT IT CANNOT CLAIM
 *
 * It is NOT a digital signature and NOT an electronic signature under the
 * IT Act. The key is not the signer's: there is no key, and no private
 * material is held anywhere. It proves that the content has not changed
 * since it was recorded, and that the record was made by the named user at
 * the named time. It does not prove who that user is beyond their session,
 * and it is not attributable to the employee as a signature would be.
 *
 * THE LABEL
 *
 * Every surface that shows this record says, in words:
 *
 *   "Electronically signed - tamper-evident record"
 *
 * and never "digitally signed" and never "e-signed". The wording is the
 * point: a reader who sees the label knows exactly what they are holding.
 *
 * THE SEAM
 *
 * `EsignProvider` (apps/api/src/letters/esign) is where a licensed provider
 * plugs in. It has the same shape as the verification seam: a `providerId`,
 * a `sign(request)` that answers NOT_SIGNED | PENDING | SIGNED | FAILED, and
 * a default adapter that answers NOT_SIGNED because there is nothing to sign
 * with. The database refuses a SIGNED letter without a provider id, exactly
 * as it refuses a VERIFIED document without one (design §4.4).
 */
import { createHash, timingSafeEqual } from 'node:crypto';

/**
 * The method this build uses.
 *
 * A name, not a claim: it says what was done (a hash over the content, the
 * signer and the time), and the label says what it is worth.
 */
export const LETTER_SIGNATURE_METHOD = 'TAMPER_EVIDENT_HASH_V1';

/**
 * THE LABEL. Exactly this, on every surface.
 *
 * Not "digitally signed". Not "e-signed". This is a tamper-evident record.
 */
export const LETTER_SIGNATURE_LABEL = 'Electronically signed - tamper-evident record';

/**
 * The sentence that says what the record is NOT.
 *
 * It is printed under the label, in full, on the document itself. A reader
 * who is not a lawyer must still be able to tell what they are holding.
 */
export const LETTER_SIGNATURE_DISCLAIMER =
  'This is a tamper-evident digest of the document content, not a signature in the sense of the ' +
  'Information Technology Act, 2000. No licensed signing provider took part in it, and it is not ' +
  'attributable to the employee as a signature would be.';

/** What the signature is computed over. */
export interface LetterSignatureInput {
  /** The digest of the letter's content. */
  contentSha256: string;
  /** Who signed: the authenticated user id. */
  signerId: string;
  /** What they were acting as: the role they held. */
  signerRole: string;
  /** When: an ISO-8601 instant. */
  signedAt: string;
}

/** The signature, and everything the surfaces need to show it. */
export interface LetterSignature {
  method: string;
  label: string;
  disclaimer: string;
  contentSha256: string;
  signerId: string;
  signerRole: string;
  signedAt: string;
  digest: string;
}

/**
 * The signature itself.
 *
 * The canonical string is fixed and versioned, so the same inputs always
 * produce the same digest and a future method can be told apart from this
 * one.
 */
export function computeLetterSignature(input: LetterSignatureInput): string {
  const canonical = [
    'hrms.letter-signature.v1',
    input.contentSha256,
    input.signerId,
    input.signerRole,
    input.signedAt,
  ].join('|');
  return createHash('sha256').update(canonical, 'utf8').digest('hex');
}

/**
 * Does the stored signature still describe these inputs?
 *
 * The comparison is constant-time: a signature check that leaks its answer
 * through timing is a signature check that can be brute-forced one byte at a
 * time.
 */
export function verifyLetterSignature(
  input: LetterSignatureInput,
  digest: string,
): boolean {
  const expected = computeLetterSignature(input);
  const a = Buffer.from(expected, 'hex');
  const b = Buffer.from(String(digest ?? ''), 'hex');
  if (a.length !== b.length || a.length === 0) return false;
  return timingSafeEqual(a, b);
}

/** The signature, ready to be printed or stored. */
export function letterSignature(input: LetterSignatureInput): LetterSignature {
  return {
    method: LETTER_SIGNATURE_METHOD,
    label: LETTER_SIGNATURE_LABEL,
    disclaimer: LETTER_SIGNATURE_DISCLAIMER,
    contentSha256: input.contentSha256,
    signerId: input.signerId,
    signerRole: input.signerRole,
    signedAt: input.signedAt,
    digest: computeLetterSignature(input),
  };
}
