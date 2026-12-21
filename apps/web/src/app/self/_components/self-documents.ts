/**
 * THE EMPLOYEE'S OWN VIEW OF THEIR DOCUMENTS (design §3.1, §2.3).
 *
 * A plain module with no React in it, so every rule below can be pinned by a
 * test without a browser.
 *
 * THE THREE GATES, AND WHY THIS FILE EXISTS
 *
 * The employee sees the SAME three answers the administrator sees, in the
 * SAME words, because the words are not written twice: they are imported
 * from the vault's own module (`app/documents/_components/verification-badge`).
 * A document on file is NOT an identity verification, and a processing
 * decision is NOT a document status - and the employee is told so in the
 * very same sentences the administrator reads.
 *
 * WHAT IS STILL MISSING
 *
 * The missing list comes from the presence gate, and it is stated as a list
 * of documents rather than as a single word: "your payroll cannot run
 * because these are missing" is a thing a person can act on, and a badge
 * that says "Complete" is not.
 */
import {
  checklistHeadline,
  formatCheckLine,
  overrideLine,
  processingLine,
  verificationBadgeView,
  type GateSummary,
} from '@/app/documents/_components/verification-badge';

export interface SelfDocument {
  id: string;
  documentType: string;
  status: string;
  verificationStatus: string;
  formatCheck: string;
  providerId: string | null;
  verifiedAt: string | null;
  identifierMasked: string | null;
  uploadedAt: string | null;
  fileName: string | null;
}

export interface SelfRequirement {
  documentType: string;
  label: string;
  required: boolean;
}

export interface SelfChecklist {
  items: SelfDocument[];
  requirements: SelfRequirement[];
  gates: GateSummary;
}

export interface UploadTypeOption {
  value: string;
  label: string;
  /** An Aadhaar or a PAN carries a number the vault masks and keys. */
  needsIdentifier: boolean;
}

/**
 * The document types the vault accepts.
 *
 * The API is the authority: `isDocumentType` refuses anything else, and the
 * magic-byte check refuses a file that is not what it says. This list is the
 * convenience the screen offers, not a second rule book.
 */
export const UPLOAD_TYPE_OPTIONS: UploadTypeOption[] = [
  { value: 'AADHAAR', label: 'Aadhaar', needsIdentifier: true },
  { value: 'PAN', label: 'PAN', needsIdentifier: true },
  { value: 'MARKSHEET_10', label: 'Class 10 marksheet', needsIdentifier: false },
  { value: 'MARKSHEET_12', label: 'Class 12 marksheet', needsIdentifier: false },
  { value: 'BANK_PROOF', label: 'Bank proof', needsIdentifier: false },
  { value: 'ADDRESS_PROOF', label: 'Address proof', needsIdentifier: false },
  { value: 'PASSPORT_PHOTO', label: 'Passport-size photograph', needsIdentifier: false },
  { value: 'QUALIFICATION_OTHER', label: 'Other qualification', needsIdentifier: false },
  { value: 'EXPERIENCE_LETTER', label: 'Experience letter', needsIdentifier: false },
];

/** The document types that carry a number the vault masks and keys. */
export const IDENTIFIER_DOCUMENT_TYPES = ['AADHAAR', 'PAN'];

/** The purpose an Aadhaar or a PAN needs a recorded consent for. */
export const DOCUMENT_COLLECTION_PURPOSE = 'EMPLOYEE_DOCUMENT_COLLECTION';

/**
 * The requirement rows, with the state of each one.
 *
 * "present" means a document of that type is on file (the presence gate's
 * own definition), and it is never confused with "verified".
 */
export function requirementRows(
  checklist: SelfChecklist | null | undefined,
): Array<{ documentType: string; label: string; required: boolean; present: boolean }> {
  const requirements = checklist?.requirements ?? [];
  const present = new Set(
    (checklist?.items ?? [])
      .filter((item) => item.status === 'UPLOADED')
      .map((item) => item.documentType),
  );
  return requirements.map((requirement) => ({
    documentType: requirement.documentType,
    label: requirement.label,
    required: requirement.required !== false,
    present: present.has(requirement.documentType),
  }));
}

/** The documents that are still missing, with their names. */
export function missingDocuments(
  checklist: SelfChecklist | null | undefined,
): Array<{ documentType: string; label: string }> {
  return requirementRows(checklist)
    .filter((row) => row.required && !row.present)
    .map((row) => ({ documentType: row.documentType, label: row.label }));
}

/**
 * The headline, in the vault's own words.
 *
 * "Documents on file: 4 of 6. Identity verification: not available."
 * Two facts, two sentences, and never a single word that could be read as
 * both.
 */
export function selfHeadline(checklist: SelfChecklist | null | undefined): string {
  return checklistHeadline(checklist?.gates);
}

/**
 * The identity line, in the vault's own words.
 *
 * A file on file is not a verified identity, and this says so before the
 * employee has to ask.
 */
export function selfIdentityLine(checklist: SelfChecklist | null | undefined): string {
  const verification = checklist?.gates?.verification;
  if (!verification) return 'Identity verification: not available';
  return verification.available
    ? `Identity verification: ${String(verification.state ?? 'not verified').toLowerCase().replace('_', ' ')}`
    : 'Identity verification: not available - no verification service is configured';
}

/** The processing decision, in the vault's own words. */
export function selfProcessingLine(checklist: SelfChecklist | null | undefined): string {
  return processingLine(checklist?.gates);
}

/**
 * The override line, in the vault's own words.
 *
 * It is null when there is no override, so the screen shows nothing about
 * one. When there IS an override, it says "processing allowed by override -
 * identity NOT verified", because an override is a decision and never a
 * verification - and it concerns the employee, so the employee is told.
 */
export function selfOverrideLine(checklist: SelfChecklist | null | undefined): string | null {
  return overrideLine(checklist?.gates);
}

/** The verification badge's own words, for one document. */
export function selfVerificationLabel(document: SelfDocument): string {
  return verificationBadgeView({
    verificationStatus: document.verificationStatus,
    providerId: document.providerId,
    verifiedAt: document.verifiedAt,
    uploadedAt: document.uploadedAt,
  }).label;
}

/** The format-check line, in the vault's own words. */
export function selfFormatCheckLine(document: SelfDocument): string {
  return formatCheckLine(document.formatCheck);
}

/**
 * The plain statement of what is still missing before payroll can run.
 *
 * It names the documents, and it says which gate is standing in the way -
 * never one word that could be read as "everything is fine".
 */
export function selfMissingStatement(
  checklist: SelfChecklist | null | undefined,
): string {
  const missing = missingDocuments(checklist);
  const gates = checklist?.gates;
  if (gates?.processing?.allowed) {
    return gates.processing.basis === 'OVERRIDE'
      ? 'Payroll processing is allowed by an administrator\'s override. Your identity is NOT verified.'
      : 'Every required document is on file. This is NOT an identity verification: no verification service is configured.';
  }
  if (missing.length === 0) {
    return 'Payroll processing is not allowed: no verification service is configured.';
  }
  const names = missing.map((row) => row.label).join(', ');
  return `Payroll processing is not allowed until these are on file: ${names}.`;
}

/**
 * The upload hint for one document type.
 *
 * An Aadhaar or a PAN carries a number, and the vault needs a recorded
 * consent for the purpose before it will accept one. The employee is told
 * both, plainly, before they pick a file - not after the upload fails.
 */
export function uploadHint(documentType: string): string {
  if (!IDENTIFIER_DOCUMENT_TYPES.includes(documentType)) {
    return 'A PDF, a PNG or a JPEG, up to 10 MB. The content is checked, not the file name.';
  }
  return (
    'A PDF, a PNG or a JPEG, up to 10 MB. Type the number the document carries: it is masked and ' +
    'keyed, and the clear value is never stored. A recorded consent for the purpose ' +
    `${DOCUMENT_COLLECTION_PURPOSE} is required before an identity document is accepted - ` +
    'if the upload is refused, ask your employer to record it.'
  );
}
