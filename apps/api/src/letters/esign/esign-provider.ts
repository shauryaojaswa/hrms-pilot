/**
 * THE eSign SEAM (design §5(e)).
 *
 * THE SHAPE
 *
 * `EsignProvider` is the offer letter's counterpart to `IdentityVerifier`:
 * an interface, an injection token, and a default adapter that does nothing
 * because there is nothing to do it with.
 *
 * WHY A PROVIDER IS NEEDED FOR A REAL SIGNATURE
 *
 * Under the Information Technology Act, 2000 a "digital signature" means
 * authentication by asymmetric cryptography under a key pair unique to the
 * subscriber (s.2(1)(p), s.3), and an "electronic signature" is an
 * authentication by an electronic technique listed in the Second Schedule
 * (s.2(1)(ta)). Both need a licensed provider: an eSign ASP, delivering
 * eKYC over Aadhaar and a signature over the document's digest. None is
 * configured in this repository, and none may be configured until the owner
 * has licensed one.
 *
 * SO THIS BUILD DOES NOT CLAIM A SIGNATURE
 *
 * The letter carries a TAMPER-EVIDENT RECORD instead - a digest over the
 * content, the signer and the time - and it says so in words on the page.
 * The provider seam is where a real signature would arrive: the outcome
 * vocabulary already has SIGNED, and the database already refuses a SIGNED
 * letter without a provider id.
 *
 * The audit action for an acceptance is `letter.accepted`, never
 * `letter.signed` (design §5(e)).
 */
import { Injectable } from '@nestjs/common';

/** What can be signed. */
export type EsignableDocument = 'OFFER';

/** The request a provider is given. */
export interface EsignRequest {
  tenantId: string;
  employeeId: string;
  letterId: string;
  /** The document to sign: the key, the digest and the type. */
  document: { key: string; sha256: string; contentType: string };
  /** The name the employee is accepting under. */
  signerName: string;
}

/** What a provider answers. */
export type EsignOutcome =
  | { status: 'NOT_SIGNED'; reason: 'NO_PROVIDER_CONFIGURED' | 'UNSUPPORTED_DOCUMENT_TYPE' }
  | { status: 'PENDING'; providerId: string; providerRef: string }
  | {
      status: 'SIGNED';
      providerId: string;
      providerRef: string;
      signedAt: string;
      /** Where the provider's signature lives. */
      signatureRef: string;
    }
  | { status: 'FAILED'; providerId: string; reason: string };

/** The seam. */
export interface EsignProvider {
  /** 'none' for the default. A SIGNED outcome cannot name it. */
  readonly providerId: string;
  /** What this provider can sign. Empty for the default. */
  readonly supports: ReadonlyArray<EsignableDocument>;
  sign(request: EsignRequest): Promise<EsignOutcome>;
}

/**
 * THE DEFAULT ADAPTER.
 *
 * It has no client, no key, no credential and no branch that could return
 * SIGNED or PENDING. It answers NOT_SIGNED, and that is the whole of it.
 */
@Injectable()
export class NoopEsign implements EsignProvider {
  readonly providerId = 'none';
  /** It supports nothing, because it signs nothing. */
  readonly supports: ReadonlyArray<EsignableDocument> = [];

  async sign(): Promise<EsignOutcome> {
    return { status: 'NOT_SIGNED', reason: 'NO_PROVIDER_CONFIGURED' };
  }
}
