/**
 * THE OFFER LETTER WORKSPACE'S VIEW MODEL.
 *
 * Everything here is derived ONLY from what the letters API really returns
 * (`apps/api/src/letters/letters.service.ts`):
 *
 *   - `present()` fields, with `content: null` in the list and full content
 *     from `GET /v1/letters/:id`;
 *   - statuses GENERATED | ACKNOWLEDGED | ESIGNED (ESIGNED needs a real
 *     eSign provider, which this build does not have);
 *   - `generate` makes the letter visible in the employee self-service
 *     portal (`/v1/self/letters`) immediately. There is no draft, release,
 *     send, viewed or expiry state, and generate sends no email.
 *
 * The helper is plain TypeScript so the lifecycle rules can be unit-tested
 * without a browser.
 */
import type { BadgeTone } from '@/components/ui/Badge';
import { formatDate, formatDateTime } from '@/lib/format';
import type { SalaryVersion } from './types';

export interface OfferLetterLine {
  code: string;
  label: string;
  kind: string;
  amountPaise: string;
}

export interface OfferLetterContent {
  kind: string;
  letterNumber: string;
  issuedOn: string;
  company: {
    name: string;
    addressLines: string[];
    gstin?: string;
    pan?: string;
  };
  employee: {
    employeeCode: string;
    fullName: string;
    designation?: string;
    department?: string;
    location?: string;
    dateOfJoining?: string;
  };
  salary: {
    versionId: string;
    structureName: string;
    validFrom: string;
    annualCtcPaise: string;
    monthly: OfferLetterLine[];
  };
  terms: string[];
}

/** One letter as `GET /v1/employees/:id/letters` returns it. */
export interface OfferLetter {
  id: string;
  tenantId: string;
  employeeId: string;
  kind: string;
  letterNumber: string;
  salaryVersionId: string | null;
  content: OfferLetterContent | null;
  contentSha256: string;
  renderSha256: string;
  objectKey: string | null;
  fileName: string | null;
  sizeBytes: string | null;
  status: string;
  signatureMethod: string;
  signatureDigest: string;
  signatureSignerId: string | null;
  signatureSignerRole: string | null;
  signatureSignedAt: string | null;
  signatureLabel: string;
  signatureDisclaimer: string;
  providerId: string | null;
  providerRef: string | null;
  generatedBy: string | null;
  generatedAt: string | null;
  acceptedAt: string | null;
}

export interface LetterVerification {
  letterId: string;
  letterNumber: string;
  ok: boolean;
  contentValid: boolean;
  signatureValid: boolean;
  renderValid: boolean;
  checks: {
    content: string;
    signature: string;
    render: string;
  };
  signature: {
    method: string;
    label: string;
    disclaimer: string;
    digest: string;
    contentSha256: string;
    signerId: string | null;
    signerRole: string | null;
    signedAt: string | null;
  };
  statement: string;
}

export interface LetterAcceptance {
  id: string;
  letterId: string;
  employeeId: string;
  actorUserId: string | null;
  signerName: string;
  letterSha256: string;
  acceptedAt: string;
  requestId: string | null;
  label: string;
}

export interface LetterStatusView {
  label: string;
  tone: BadgeTone;
}

/**
 * A letter's state, in words. "Generated" is NOT success: the employee has
 * not accepted it yet. Only ACKNOWLEDGED means the employee acted.
 */
export function letterStatusView(status: string | null | undefined): LetterStatusView {
  switch (String(status ?? '')) {
    case 'ACKNOWLEDGED':
      return { label: 'Accepted', tone: 'success' };
    case 'GENERATED':
      return { label: 'Generated - waiting for acceptance', tone: 'warning' };
    case 'ESIGNED':
      return { label: 'Electronically signed - waiting for acceptance', tone: 'warning' };
    default: {
      const words = String(status ?? '')
        .replace(/[_-]+/g, ' ')
        .trim()
        .toLowerCase();
      return {
        label: words.length > 0 ? words.charAt(0).toUpperCase() + words.slice(1) : 'Unknown',
        tone: 'neutral',
      };
    }
  }
}

/** Newest letter first, without trusting the list order blindly. */
export function sortLetters(letters: OfferLetter[]): OfferLetter[] {
  return [...letters].sort((a, b) => {
    const at = a.generatedAt ? Date.parse(a.generatedAt) : 0;
    const bt = b.generatedAt ? Date.parse(b.generatedAt) : 0;
    return bt - at;
  });
}

/**
 * The salary version the backend would use at generation time: an open-ended
 * version (`validTo` empty) with the latest `validFrom`. The API picks
 * `valid_to IS NULL ORDER BY valid_from DESC LIMIT 1`.
 */
export function salaryVersionInForce(versions: SalaryVersion[]): SalaryVersion | null {
  const open = versions.filter((version) => !version.validTo);
  if (open.length === 0) return null;
  return [...open].sort((a, b) =>
    String(b.validFrom ?? '').localeCompare(String(a.validFrom ?? '')),
  )[0]!;
}

export type LifecycleState = 'done' | 'waiting' | 'next' | 'blocked';

export interface LifecycleStep {
  key: 'salary' | 'letter' | 'portal' | 'acceptance';
  label: string;
  detail: string;
  state: LifecycleState;
  stateLabel: string;
}

const STATE_LABEL: Record<LifecycleState, string> = {
  done: 'Done',
  waiting: 'Waiting',
  next: 'Next step',
  blocked: 'Blocked',
};

/**
 * The real lifecycle: salary version in force -> letter generated & visible
 * in the employee portal -> employee acceptance. No invented "sent",
 * "viewed" or "email delivered" stages.
 */
export function offerLetterLifecycle(
  salaryInForce: SalaryVersion | null,
  latestLetter: OfferLetter | null,
): LifecycleStep[] {
  const salaryReady = salaryInForce !== null;
  const generated = latestLetter !== null;
  const accepted = latestLetter?.status === 'ACKNOWLEDGED';

  const salary: LifecycleStep = salaryReady
    ? {
        key: 'salary',
        label: 'Salary version in force',
        detail: `Recorded, effective from ${formatDate(salaryInForce.validFrom)}.`,
        state: 'done',
        stateLabel: STATE_LABEL.done,
      }
    : {
        key: 'salary',
        label: 'Salary version in force',
        detail: 'None recorded. An offer letter states the actual recorded compensation.',
        state: generated ? 'done' : 'blocked',
        stateLabel: generated ? STATE_LABEL.done : STATE_LABEL.blocked,
      };

  const letter: LifecycleStep = generated
    ? {
        key: 'letter',
        label: 'Offer letter generated',
        detail: `${latestLetter.letterNumber}, issued ${formatDate(latestLetter.generatedAt)}.`,
        state: 'done',
        stateLabel: STATE_LABEL.done,
      }
    : {
        key: 'letter',
        label: 'Offer letter generated',
        detail: 'Not generated yet.',
        state: 'next',
        stateLabel: STATE_LABEL.next,
      };

  const portal: LifecycleStep = generated
    ? {
        key: 'portal',
        label: 'Available in employee portal',
        detail: `Listed in the employee's self-service portal at /self/letters as soon as it was generated. No email is sent.`,
        state: 'done',
        stateLabel: STATE_LABEL.done,
      }
    : {
        key: 'portal',
        label: 'Available in employee portal',
        detail: 'Appears in the employee portal immediately when the letter is generated.',
        state: 'next',
        stateLabel: STATE_LABEL.next,
      };

  const acceptance: LifecycleStep = accepted
    ? {
        key: 'acceptance',
        label: 'Employee acceptance',
        detail: `Accepted ${formatDateTime(latestLetter.acceptedAt)}. Electronic acceptance - not a digital signature.`,
        state: 'done',
        stateLabel: STATE_LABEL.done,
      }
    : generated
      ? {
          key: 'acceptance',
          label: 'Employee acceptance',
          detail: 'Waiting for the employee to accept it in their portal.',
          state: 'waiting',
          stateLabel: STATE_LABEL.waiting,
        }
      : {
          key: 'acceptance',
          label: 'Employee acceptance',
          detail: 'No letter to accept yet.',
          state: 'next',
          stateLabel: STATE_LABEL.next,
        };

  return [salary, letter, portal, acceptance];
}

/** "12.3 KB" from a decimal string of bytes; "—" when unknown. */
export function formatBytes(sizeBytes: string | null | undefined): string {
  if (sizeBytes === null || sizeBytes === undefined || sizeBytes === '') return '—';
  const bytes = Number(sizeBytes);
  if (!Number.isFinite(bytes) || bytes < 0) return '—';
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

/** A short, human form of a hex digest: first 12 characters + ellipsis. */
export function shortDigest(digest: string | null | undefined): string {
  const text = String(digest ?? '');
  return text.length > 12 ? `${text.slice(0, 12)}…` : text || '—';
}

/** Component kind label used in the preview table. */
export function componentKindLabel(kind: string | null | undefined): string {
  switch (String(kind ?? '').toUpperCase()) {
    case 'EARNING':
      return 'Earning';
    case 'DEDUCTION':
      return 'Deduction';
    case 'EMPLOYER':
      return 'Employer contribution';
    default:
      return kind ? String(kind) : '—';
  }
}
