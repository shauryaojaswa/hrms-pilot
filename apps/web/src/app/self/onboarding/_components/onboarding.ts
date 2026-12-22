/**
 * THE EMPLOYEE'S OWN ONBOARDING CHECKLIST (master prompt B1, design §2.3).
 *
 * A plain module with no React in it, so every rule below can be pinned by a
 * test without a browser.
 *
 * THE ONE RULE THIS MODULE EXISTS FOR
 *
 * A state is only ever shown when the API returned it.
 *
 *   missing   the employer asked for it and no document of that type is on
 *             file (the API's own presence gate);
 *   uploaded  a document of that type IS on file (`status = 'UPLOADED'`);
 *   verified  a NAMED provider confirmed it, at a moment - and nothing else
 *             can produce that word;
 *   NOT
 *   VERIFIED  the honest state of everything else: no licensed verification
 *             provider is connected to this build, so nothing uploaded here
 *             can be marked as verified.
 *
 * The verification words come from the vault's own module
 * (`app/documents/_components/verification-badge`), so the employee reads
 * exactly what the administrator reads and there is no second vocabulary.
 *
 * THE THREE GATES NEVER COLLAPSE
 *
 * Presence (missing / on file) is not verification (verified / not verified),
 * and neither of them is the decision about whether payroll may proceed.
 * This module keeps the three apart: the checklist rows carry the first two,
 * and the gates are carried as they arrive.
 */
import { verificationBadgeView, type GateSummary } from '@/app/documents/_components/verification-badge';
import type { BadgeTone } from '@/components/ui/Badge';

/** A document the employee has uploaded (or superseded, or withdrawn). */
export interface OnboardingDocument {
  id: string;
  documentType: string;
  status: string;
  verificationStatus: string;
  formatCheck?: string;
  providerId: string | null;
  verifiedAt: string | null;
  uploadedAt: string | null;
  identifierMasked: string | null;
  fileName: string | null;
}

/** One line of the employer's catalogue: what they ask for. */
export interface OnboardingRequirement {
  documentType: string;
  label: string;
  required: boolean;
}

/** What `GET /v1/self/documents` answers. */
export interface OnboardingChecklist {
  items: OnboardingDocument[];
  requirements: OnboardingRequirement[];
  gates: GateSummary;
  override?: {
    id?: string;
    actorId?: string;
    reason?: string;
    grantedAt?: string;
    expiresAt?: string | null;
  } | null;
}

/** The PRESENCE state of one line of the checklist. */
export type OnboardingPresence = 'MISSING' | 'ON_FILE';

/** One line of the employee's checklist. */
export interface OnboardingItem {
  documentType: string;
  label: string;
  required: boolean;
  presence: OnboardingPresence;
  /** The presence state, in words: "Not uploaded" / "On file". */
  presenceLabel: string;
  /** The verification state, in the vault's own words. Null when there is nothing to verify. */
  verificationLabel: string | null;
  verificationTone: BadgeTone;
  /** True ONLY when a named provider confirmed the document at a moment. */
  verified: boolean;
  uploadedAt: string | null;
  identifierMasked: string | null;
}

/**
 * The checklist, one row per thing the employer asked for.
 *
 * The rows come from the employer's catalogue - the API's `requirements` -
 * and not from a list written in this file: a document the employer never
 * asked for is not a step in their checklist, and inventing one would be a
 * claim the API did not make.
 */
export function onboardingItems(
  checklist: OnboardingChecklist | null | undefined,
): OnboardingItem[] {
  const requirements = checklist?.requirements ?? [];
  const onFile = new Map<string, OnboardingDocument>();
  for (const document of checklist?.items ?? []) {
    if (document.status !== 'UPLOADED') continue;
    // A replacement supersedes the old one; the newest row of a type is the
    // one on file.
    if (!onFile.has(document.documentType)) onFile.set(document.documentType, document);
  }
  return requirements.map((requirement) => {
    const document = onFile.get(requirement.documentType) ?? null;
    const base = {
      documentType: requirement.documentType,
      label: requirement.label,
      required: requirement.required !== false,
      uploadedAt: document?.uploadedAt ?? null,
      identifierMasked: document?.identifierMasked ?? null,
    };
    if (!document) {
      return {
        ...base,
        presence: 'MISSING' as OnboardingPresence,
        presenceLabel: 'Not uploaded',
        // There is nothing to verify yet: saying "not verified" about a
        // document that was never uploaded would be a claim about a file
        // that does not exist.
        verificationLabel: null,
        verificationTone: 'neutral' as BadgeTone,
        verified: false,
      };
    }
    const badge = verificationBadgeView({
      verificationStatus: document.verificationStatus,
      providerId: document.providerId,
      verifiedAt: document.verifiedAt,
      uploadedAt: document.uploadedAt,
    });
    return {
      ...base,
      presence: 'ON_FILE' as OnboardingPresence,
      presenceLabel: 'On file',
      verificationLabel: badge.label,
      verificationTone: badge.tone,
      verified: badge.positive,
    };
  });
}

export interface OnboardingProgress {
  /** How many of the required documents are on file. */
  done: number;
  /** How many the employer asked for. */
  total: number;
  /** The progress line, in words. */
  label: string;
  /** True when there is nothing to do. Never used to paint a success. */
  complete: boolean;
}

/**
 * The progress line: "3 of 5 documents on file".
 *
 * A tenant with no catalogue has nothing to do, and the line says so rather
 * than painting an empty success.
 */
export function onboardingProgress(
  checklist: OnboardingChecklist | null | undefined,
): OnboardingProgress {
  const items = onboardingItems(checklist).filter((item) => item.required);
  const total = items.length;
  const done = items.filter((item) => item.presence === 'ON_FILE').length;
  return {
    done,
    total,
    label:
      total === 0
        ? 'Your employer has not asked for any documents yet.'
        : `${done} of ${total} documents on file.`,
    complete: total > 0 && done === total,
  };
}

/**
 * Why a document on file is not a verified identity.
 *
 * The sentence changes with the API: when a provider exists, the screen says
 * so; when none does, it says that verification needs a licensed provider.
 */
export function verificationExplainer(gates: GateSummary | null | undefined): string {
  const verification = gates?.verification;
  if (!verification) return 'Identity verification: not available.';
  return verification.available
    ? 'A licensed provider checks your identity documents. The state of each one is shown beside it.'
    : 'Verification needs a licensed provider. No verification service is connected to this system, ' +
      'so a document you upload is on file but NOT verified - nobody can confirm from here that it is really yours.';
}

/**
 * The identity line, in the vault's own words.
 *
 * "Not verified" is the honest state, and the screen says why before anybody
 * has to ask.
 */
export function onboardingIdentityLine(gates: GateSummary | null | undefined): string {
  const verification = gates?.verification;
  if (!verification) return 'Identity verification: not available';
  return verification.available
    ? `Identity verification: ${String(verification.state ?? 'not verified').toLowerCase().replace('_', ' ')}`
    : 'Identity verification: NOT verified - no verification service is configured';
}

/**
 * The processing decision, in the vault's own words.
 *
 * It is a decision, never a document status, and it says so.
 */
export function onboardingProcessingLine(gates: GateSummary | null | undefined): string {
  const processing = gates?.processing;
  if (!processing) return 'Payroll processing: unknown';
  if (!processing.allowed) {
    return `Payroll processing: not allowed - ${processing.reason ?? 'required documents are missing'}`;
  }
  if (processing.basis === 'OVERRIDE') {
    return processing.identityVerified
      ? 'Payroll processing: allowed by override - identity confirmed by a provider'
      : 'Payroll processing: allowed by override - identity NOT verified';
  }
  return processing.identityVerified
    ? 'Payroll processing: allowed - documents on file and the identity confirmed by a provider'
    : 'Payroll processing: allowed on documents on file - this is not an identity verification';
}

/**
 * The override line, in the vault's own words.
 *
 * Null when there is no override, so the screen says nothing about one.
 */
export function onboardingOverrideLine(
  checklist: OnboardingChecklist | null | undefined,
): string | null {
  const override = checklist?.override;
  if (!override) return null;
  const when = override.grantedAt ? override.grantedAt : 'an unknown date';
  const who = override.actorId ?? 'an unknown administrator';
  const why = override.reason ?? 'no reason was recorded';
  return `Your payroll may proceed under an administrator's override, granted by ${who} on ${when}: ${why} ` +
    'This is not a verification: your identity is still NOT verified.';
}
