/**
 * THE IDENTIFIER: masked, keyed, and never stored in the clear.
 *
 * The design §5(b) makes one recommendation and it is the one implemented
 * here: DO NOT STORE THE FULL NUMBER IN A BUSINESS COLUMN.
 *
 * | Field    | Aadhaar                | PAN              |
 * |----------|------------------------|------------------|
 * | display  | `XXXX XXXX 1234`       | `XXXXX1234X`     |
 * | matching | keyed HMAC-SHA-256, with a server-side pepper |
 * | recoverable value | only if a future verifier needs it: a separate vault table, `encryptIdentifier` v1 envelope, no general SELECT grant - NOT BUILT, because no provider exists |
 *
 * THE REASON A PLAIN HASH IS NOT ENOUGH
 *
 * Twelve digits is a small space: a plain SHA-256 of an Aadhaar number is
 * brute-forceable in minutes, so a plain hash would publish the number to
 * anyone with the row. A KEYED hash cannot be brute-forced without the key,
 * and the key never leaves the server.
 *
 * WHERE THE KEY COMES FROM
 *
 * The identifier encryption key that is already required in production
 * (`HRMS_IDENTIFIER_ENCRYPTION_KEY`, apps/api/src/common/crypto.ts) is
 * domain-separated with a label, exactly as `crypto.ts` does for its own
 * sub-keys. No new secret is needed, and the deployed environment contract
 * does not change. A missing key in production is fatal: `crypto.ts` refuses
 * to start without it, and this module inherits that refusal.
 *
 * WHAT IS NOT HERE
 *
 * The clear value is used for the mask and for the match key and then
 * discarded. It is never written to a column, never written to a log, never
 * written to the audit trail, never written to an error message, and never
 * put in an object key.
 *
 * AND THE HONEST LIMIT (design §3.1)
 *
 * The IMAGE of an Aadhaar card CONTAINS the full number. "We do not store the
 * Aadhaar number" is true of the COLUMNS, not of the object: the scan is in
 * the bucket, encrypted and access-controlled, and it holds the number in
 * its pixels. The design says so; this module does not pretend otherwise.
 */
import { createHash, createHmac } from 'node:crypto';
import { loadIdentifierEncryptionKey } from '../common/crypto.js';
import type { VerifiableDocumentType } from './document-types.js';

/** The domain label: the match key is NOT the encryption key. */
const MATCH_KEY_LABEL = 'identifier-match';

/**
 * The bytes of the match key.
 *
 * Derived from the server-side identifier key with a domain label, so the
 * match key cannot be used to decrypt anything and the encryption key cannot
 * be used as a match key.
 */
function matchKey(): Buffer {
  const key = loadIdentifierEncryptionKey();
  return createHash('sha256')
    .update(Buffer.concat([key, Buffer.from(MATCH_KEY_LABEL, 'utf8')]))
    .digest();
}

/**
 * The canonical form of an identifier: digits only for an Aadhaar, upper case
 * for a PAN.
 *
 * "1234 5678 9012" and "123456789012" are the same number, and they must
 * produce the same match key - otherwise the key answers a question nobody
 * asked.
 */
export function normalizeIdentifier(kind: VerifiableDocumentType, value: string): string {
  const raw = String(value ?? '').trim();
  if (kind === 'AADHAAR') return raw.replace(/[\s-]/g, '');
  return raw.toUpperCase();
}

/**
 * The masked display form (design §5(b)).
 *
 * Aadhaar: `XXXX XXXX 1234` - the last four digits, nothing else.
 * PAN:     `XXXXX1234X`     - the design's own spelling.
 */
export function maskIdentifier(kind: VerifiableDocumentType, value: string): string {
  const normalized = normalizeIdentifier(kind, value);
  if (kind === 'AADHAAR') {
    if (normalized.length < 4) return 'XXXX XXXX ****';
    const last4 = normalized.slice(-4);
    return `XXXX XXXX ${last4}`;
  }
  if (normalized.length < 10) return 'XXXXX****X';
  return `XXXXX${normalized.slice(5, 9)}${normalized.slice(9, 10)}`;
}

/**
 * The keyed match key: a hex HMAC-SHA-256 over the kind and the normalised
 * value.
 *
 * The kind is part of the message, so an Aadhaar key and a PAN key can never
 * collide even when the digits happen to be the same.
 */
export function identifierMatchKey(kind: VerifiableDocumentType, value: string): string {
  const normalized = normalizeIdentifier(kind, value);
  return createHmac('sha256', matchKey())
    .update(`${kind}:${normalized}`, 'utf8')
    .digest('hex');
}

/**
 * The FORMAT CHECK - and nothing more (design §2.3.1).
 *
 * A shape check: "this number could exist", never "this is the person".
 * The Verhoeff checksum that is commonly cited for Aadhaar is deliberately
 * NOT implemented here: the design lists it under COULD NOT VERIFY (§8.9) and
 * says the design does not depend on it. A checksum would look like a
 * verification and would not be one.
 *
 * The result goes into `format_check`, its own field, with its own label.
 * It NEVER moves `verification_status`.
 */
export function checkIdentifierFormat(
  kind: VerifiableDocumentType,
  value: string,
): 'WELL_FORMED' | 'MALFORMED' {
  const normalized = normalizeIdentifier(kind, value);
  if (kind === 'AADHAAR') {
    return /^[0-9]{12}$/.test(normalized) ? 'WELL_FORMED' : 'MALFORMED';
  }
  // The PAN shape the design names: five letters, four digits, one letter.
  return /^[A-Z]{5}[0-9]{4}[A-Z]$/.test(normalized) ? 'WELL_FORMED' : 'MALFORMED';
}

/** The label for a format-check state - always says what it is NOT. */
export function formatCheckLabel(state: string | null | undefined): string {
  switch (state) {
    case 'WELL_FORMED':
      return 'Format looks valid - this is not a verification';
    case 'MALFORMED':
      return 'Format does not look right - this is not a verification';
    default:
      return 'Format not checked - this is not a verification';
  }
}
