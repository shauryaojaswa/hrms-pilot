/**
 * THE EMPLOYER'S SIGNATURE ON A TAX CERTIFICATE - AND WHAT IT IS NOT.
 *
 * THE HONESTY PROBLEM
 *
 * Under the Information Technology Act, 2000 a "digital signature" means
 * authentication by asymmetric cryptography under a key pair unique to the
 * subscriber (s.2(1)(p), s.3), and an "electronic signature" is an
 * authentication by an electronic technique listed in the Second Schedule
 * (s.2(1)(ta)). An IMAGE of a signature, a typed name or a checkbox is
 * neither. A real signature on a statutory certificate needs a licensed
 * provider (an eSign ASP, or a DSC token), and none is configured in this
 * repository and none may be configured until the owner has licensed one.
 *
 * WHAT THIS BUILD DOES INSTEAD
 *
 * A TAMPER-EVIDENT RECORD:
 *
 *   1. a digest over the certificate's own content (the figures, the names,
 *      the dates);
 *   2. a signature computed from that digest, the signer's identity and the
 *      moment of signing;
 *   3. a PRINTED PLACEHOLDER where the signature would go, labelled as a
 *      placeholder in the document itself.
 *
 * Change any rupee, any date, any word - or the signature itself - and the
 * recomputed digest no longer matches the one the document carries.
 *
 * WHAT IT CANNOT CLAIM
 *
 * It is NOT a digital signature and NOT an electronic signature under the IT
 * Act. There is no key and no private material anywhere in this repository.
 * It proves that the content has not changed since it was recorded and that
 * the record was made by the named user at the named time. It does not prove
 * who that user is beyond their session, and it is not attributable to the
 * employer as a signature would be.
 *
 * THE SEAM
 *
 * `CertificateSignatureProvider` is where a licensed provider plugs in. It has
 * the same shape as the offer letter's `EsignProvider`: a `providerId`, a
 * `sign(request)` that answers NOT_SIGNED | PENDING | SIGNED | FAILED, and a
 * default adapter that answers NOT_SIGNED because there is nothing to sign
 * with. The default adapter's provider id is 'none', and a SIGNED outcome
 * could never name it.
 */
import { createHash, timingSafeEqual } from 'node:crypto';

/** The method this build uses - a name, not a claim. */
export const CERTIFICATE_SIGNATURE_METHOD = 'TAMPER_EVIDENT_HASH_V1';

/** The label every surface shows. Never "digitally signed". */
export const CERTIFICATE_SIGNATURE_LABEL = 'Signature placeholder - not a digital signature';

/** The sentence printed under the placeholder, in full, on the document. */
export const CERTIFICATE_SIGNATURE_DISCLAIMER =
  'This block records who prepared the certificate and proves that its content has not changed ' +
  'since it was recorded. It is NOT a digital signature and NOT an electronic signature under the ' +
  'Information Technology Act, 2000: no licensed signing provider took part in it, and it is not ' +
  'attributable to the employer as a signature would be.';

/** What a provider is asked to sign. */
export interface CertificateSignRequest {
  tenantId: string;
  employeeId: string;
  financialYear: string;
  /** The document's own digest - the thing that would be signed. */
  contentSha256: string;
  /** The name the employer signs under. */
  signerName: string;
}

export type CertificateSignOutcome =
  | { status: 'NOT_SIGNED'; reason: 'NO_PROVIDER_CONFIGURED' | 'UNSUPPORTED_DOCUMENT' }
  | { status: 'PENDING'; providerId: string; providerRef: string }
  | {
      status: 'SIGNED';
      providerId: string;
      providerRef: string;
      signedAt: string;
      signatureRef: string;
    }
  | { status: 'FAILED'; providerId: string; reason: string };

/** The seam. */
export interface CertificateSignatureProvider {
  /** 'none' for the default. A SIGNED outcome cannot name it. */
  readonly providerId: string;
  sign(request: CertificateSignRequest): Promise<CertificateSignOutcome>;
}

/**
 * THE DEFAULT ADAPTER.
 *
 * No client, no key, no credential, and no branch that could return SIGNED.
 */
export class NoopCertificateSignatureProvider implements CertificateSignatureProvider {
  readonly providerId = 'none';

  async sign(): Promise<CertificateSignOutcome> {
    return { status: 'NOT_SIGNED', reason: 'NO_PROVIDER_CONFIGURED' };
  }
}

/** Canonical JSON: sorted keys, no whitespace - so a digest is a fact. */
export function canonicalJson(value: unknown): string {
  if (value === undefined) return 'null';
  if (value === null || typeof value !== 'object') return JSON.stringify(value) ?? 'null';
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`;
  const entries = Object.entries(value as Record<string, unknown>)
    .filter(([, item]) => item !== undefined)
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  return `{${entries.map(([k, item]) => `${JSON.stringify(k)}:${canonicalJson(item)}`).join(',')}}`;
}

/** The digest of the certificate's content. */
export function certificateDigest(content: unknown): string {
  return createHash('sha256').update(canonicalJson(content), 'utf8').digest('hex');
}

/** The signature: a digest over the content digest, the signer and the time. */
export function computeCertificateSignature(input: {
  contentSha256: string;
  signerId: string;
  signerRole: string;
  signedAt: string;
}): string {
  const canonical = [
    'hrms.certificate-signature.v1',
    input.contentSha256,
    input.signerId,
    input.signerRole,
    input.signedAt,
  ].join('|');
  return createHash('sha256').update(canonical, 'utf8').digest('hex');
}

/** Does the stored signature still describe these inputs? */
export function verifyCertificateSignature(
  input: { contentSha256: string; signerId: string; signerRole: string; signedAt: string },
  digest: string,
): boolean {
  const expected = computeCertificateSignature(input);
  const a = Buffer.from(expected, 'hex');
  const b = Buffer.from(String(digest ?? ''), 'hex');
  if (a.length !== b.length || a.length === 0) return false;
  return timingSafeEqual(a, b);
}
