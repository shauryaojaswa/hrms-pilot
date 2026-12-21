/**
 * THE VERIFICATION BADGE (design §4.4, lock 3 - the UI level).
 *
 * One function maps a document's verification state to what the screen says.
 * It is a plain module with no React in it, so the rule can be pinned by a
 * test without a browser.
 *
 * THE RULE
 *
 * The ONLY branch that renders a positive mark requires a provider id AND a
 * timestamp: a document reads as "verified" only when a named provider
 * confirmed it, at a moment. Everything else - including a row whose
 * database status happens to say VERIFIED - reads as what it is.
 *
 * A state the noop verifier can produce NEVER renders the word "verified",
 * except the NOT VERIFIED state itself, whose label is "Unverified - no
 * verification service is configured" (design §4.6).
 *
 * THE WORDS ARE THE DESIGN'S (design §4.6)
 *
 *   default      Unverified - no verification service is configured
 *   after upload Uploaded 21 Dec 2026 - not verified
 *   format check Format looks valid - this is not a verification
 *   a provider   Pending with <provider> / Verified by <provider> on <date>
 *                / Verification failed: <reason>
 *   checklist    Documents on file: 4 of 6. Identity verification: not available.
 *
 * The checklist header is NEVER a single "Complete" badge that could be read
 * as "verified".
 */
import { formatDate } from '../../../lib/format';

export type BadgeTone = 'neutral' | 'success' | 'warning' | 'danger' | 'info';

export interface VerificationBadgeInput {
  /** The document's `verification_status`. */
  verificationStatus?: string | null;
  /** The provider that produced the result. */
  providerId?: string | null;
  /** When the provider produced it. */
  verifiedAt?: string | null;
  /** When the document was uploaded. */
  uploadedAt?: string | null;
  /** The provider's reason, for a failed or inconclusive result. */
  reason?: string | null;
}

export interface VerificationBadgeView {
  /** The badge's own text. */
  label: string;
  tone: BadgeTone;
  /**
   * True only when a NAMED provider confirmed the identity.
   *
   * This is the switch the positive styling hangs on, so a row that says
   * VERIFIED without a provider cannot be styled as verified.
   */
  positive: boolean;
  /** The upload line, in its own words: "Uploaded 21 Dec 2026 - not verified". */
  uploadedLine: string | null;
}

/** The states the noop verifier can produce, and the states it cannot. */
export const REACHABLE_WITHOUT_A_PROVIDER = [
  'NOT_VERIFIED',
  'PENDING',
  'FAILED',
  'INCONCLUSIVE',
  'EXPIRED',
] as const;

function providerName(providerId: string | null | undefined): string | null {
  const value = String(providerId ?? '').trim();
  if (value.length === 0) return null;
  // 'none' is the noop verifier's id. It is not a provider and it never will
  // be one: it names the absence of a verification service.
  if (value === 'none') return null;
  return value;
}

/**
 * What the badge says.
 *
 * The positive branch is guarded twice - a provider id and a timestamp - and
 * a row whose status says VERIFIED without both of them is shown as what it
 * is: a row that claims a verification nobody performed.
 */
export function verificationBadgeView(input: VerificationBadgeInput): VerificationBadgeView {
  const status = String(input.verificationStatus ?? 'NOT_VERIFIED').toUpperCase();
  const provider = providerName(input.providerId);
  const verifiedAt = input.verifiedAt ? String(input.verifiedAt) : null;
  const uploadedLine = input.uploadedAt
    ? `Uploaded ${formatDate(input.uploadedAt)} - not verified`
    : null;

  if (status === 'VERIFIED') {
    if (provider && verifiedAt) {
      return {
        label: `Verified by ${provider} on ${formatDate(verifiedAt)}`,
        tone: 'success',
        positive: true,
        uploadedLine,
      };
    }
    return {
      label: 'A verification is recorded without a provider - not accepted',
      tone: 'danger',
      positive: false,
      uploadedLine,
    };
  }

  if (status === 'PENDING') {
    return {
      label: provider
        ? `Pending with ${provider}`
        : 'Pending - no verification service is configured',
      tone: provider ? 'info' : 'neutral',
      positive: false,
      uploadedLine,
    };
  }

  if (status === 'FAILED') {
    return {
      label: `Verification failed: ${input.reason ?? 'the provider did not confirm the identity'}`,
      tone: 'danger',
      positive: false,
      uploadedLine,
    };
  }

  if (status === 'INCONCLUSIVE') {
    return {
      label: `Verification inconclusive: ${input.reason ?? 'the provider could not decide'}`,
      tone: 'warning',
      positive: false,
      uploadedLine,
    };
  }

  if (status === 'EXPIRED') {
    return {
      label: 'Verification expired',
      tone: 'warning',
      positive: false,
      uploadedLine,
    };
  }

  return {
    label: 'Unverified - no verification service is configured',
    tone: 'neutral',
    positive: false,
    uploadedLine,
  };
}

/** The format-check line, in its own words and its own muted style. */
export function formatCheckLine(formatCheck: string | null | undefined): string {
  switch (String(formatCheck ?? 'NOT_CHECKED').toUpperCase()) {
    case 'WELL_FORMED':
      return 'Format looks valid - this is not a verification';
    case 'MALFORMED':
      return 'Format does not look right - this is not a verification';
    default:
      return 'Format not checked - this is not a verification';
  }
}

export interface GateSummary {
  presence?: { requiredCount?: number; presentCount?: number; missing?: string[]; complete?: boolean };
  verification?: { state?: string; providerId?: string | null; verifiedAt?: string | null; available?: boolean };
  processing?: {
    allowed?: boolean;
    basis?: string;
    identityVerified?: boolean;
    reason?: string;
    /**
     * The audited admin override the decision rests on (design §3.7).
     *
     * It is a DECISION about processing. It is never a verification, and it
     * never changes what the identity card says.
     */
    override?: {
      id?: string;
      actorId?: string;
      reason?: string;
      grantedAt?: string;
      expiresAt?: string | null;
    } | null;
  };
}

/**
 * The checklist header (design §4.6).
 *
 * "Documents on file: 4 of 6. Identity verification: not available."
 *
 * Two facts, two sentences, one of them about the FILES and one of them about
 * the IDENTITY. Never a single word that could be read as both.
 */
export function checklistHeadline(gates: GateSummary | null | undefined): string {
  const presence = gates?.presence;
  const verification = gates?.verification;
  const required = presence?.requiredCount ?? 0;
  const present = presence?.presentCount ?? 0;
  const files = required === 0 ? 'No document requirements are configured' : `Documents on file: ${present} of ${required}`;
  const identity = verification?.available
    ? `Identity verification: ${String(verification.state ?? 'not verified').toLowerCase().replace('_', ' ')}`
    : 'Identity verification: not available';
  return `${files}. ${identity}.`;
}

/**
 * The processing line, in its own words.
 *
 * The third gate is a decision, and it is never merged with the other two:
 * "allowed on documents on file" says nothing about the identity, and the
 * identity's own line says nothing about the decision.
 *
 * AN OVERRIDE SAYS WHAT IT IS (design §3.7)
 *
 * When the decision rests on an audited admin override, the line says so -
 * and it says that the identity is NOT verified, because an override is an
 * authorisation decision and never a verification. There is no branch in
 * which an override produces a verified-looking badge.
 */
export function processingLine(gates: GateSummary | null | undefined): string {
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
 * The override's own line: who, when, why (design §5(d)).
 *
 * Null when there is no override - the screen then shows nothing about one.
 */
export function overrideLine(gates: GateSummary | null | undefined): string | null {
  const override = gates?.processing?.override;
  if (!override) return null;
  const when = override.grantedAt ? formatDate(override.grantedAt) : 'an unknown date';
  const who = override.actorId ?? 'an unknown administrator';
  const why = override.reason ?? 'no reason was recorded';
  return `Allowed by override ${override.id ?? '(unknown)'} - granted by ${who} on ${when}: ${why}`;
}
