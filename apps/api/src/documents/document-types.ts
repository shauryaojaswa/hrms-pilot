/**
 * THE DOCUMENT VOCABULARY (design §3.1).
 *
 * The closed list of document types, taken from the design and nothing else.
 * The design writes it as
 *
 *   AADHAAR, PAN, MARKSHEET_10, MARKSHEET_12, BANK_PROOF, ADDRESS_PROOF,
 *   PASSPORT_PHOTO, QUALIFICATION_OTHER, EXPERIENCE_LETTER, ...
 *
 * and the trailing "..." is the design's own ellipsis: the list is not
 * finished there, and this file does not invent the rest. What IS here is
 * what the design names, and the database refuses any other value (0057), so
 * a typo cannot become a document type.
 *
 * Only two of these can be VERIFIED at all (design §4.1): an Aadhaar and a
 * PAN. Everything else is a document on file - present, or not.
 */

/** Every document type this build knows. */
export const DOCUMENT_TYPES = [
  'AADHAAR',
  'PAN',
  'MARKSHEET_10',
  'MARKSHEET_12',
  'BANK_PROOF',
  'ADDRESS_PROOF',
  'PASSPORT_PHOTO',
  'QUALIFICATION_OTHER',
  'EXPERIENCE_LETTER',
] as const;

export type DocumentType = (typeof DOCUMENT_TYPES)[number];

/**
 * The document types a licensed verifier could ever check.
 *
 * A marksheet has no number to check against an authority: it is a sheet of
 * paper. An Aadhaar and a PAN do - and even for those, only a LICENSED
 * provider can answer (design §5(b)).
 */
export const VERIFIABLE_DOCUMENT_TYPES = ['AADHAAR', 'PAN'] as const;

export type VerifiableDocumentType = (typeof VERIFIABLE_DOCUMENT_TYPES)[number];

/** The verification states (design §4.3). */
export const VERIFICATION_STATUSES = [
  'NOT_VERIFIED',
  'PENDING',
  'VERIFIED',
  'FAILED',
  'INCONCLUSIVE',
  'EXPIRED',
] as const;

export type VerificationStatus = (typeof VERIFICATION_STATUSES)[number];

/**
 * The format check states (design §4.3).
 *
 * NOT a verification state. This is a typo check on the SHAPE of a number,
 * it lives in its own field, and it never moves `verification_status`.
 */
export const FORMAT_CHECK_STATES = ['NOT_CHECKED', 'WELL_FORMED', 'MALFORMED'] as const;

export type FormatCheckState = (typeof FORMAT_CHECK_STATES)[number];

export function isDocumentType(value: unknown): value is DocumentType {
  return typeof value === 'string' && (DOCUMENT_TYPES as readonly string[]).includes(value);
}

export function isVerifiableDocumentType(value: unknown): value is VerifiableDocumentType {
  return typeof value === 'string' && (VERIFIABLE_DOCUMENT_TYPES as readonly string[]).includes(value);
}

/** The human name of a document type. */
export const DOCUMENT_TYPE_LABELS: Record<DocumentType, string> = {
  AADHAAR: 'Aadhaar',
  PAN: 'PAN',
  MARKSHEET_10: 'Class 10 marksheet',
  MARKSHEET_12: 'Class 12 marksheet',
  BANK_PROOF: 'Bank proof',
  ADDRESS_PROOF: 'Address proof',
  PASSPORT_PHOTO: 'Passport-size photograph',
  QUALIFICATION_OTHER: 'Other qualification',
  EXPERIENCE_LETTER: 'Experience letter',
};
