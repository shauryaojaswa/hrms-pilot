import type { ReactNode } from 'react';
import { AlertTriangle, Clock, Loader2, Lock, ShieldAlert, ShieldCheck, XCircle } from 'lucide-react';
import { Badge, type BadgeTone } from './Badge';

/** The tone vocabulary shared by every status in the product. */
const STATUS_TONE: Record<string, BadgeTone> = {
  // People
  ACTIVE: 'success',
  NOTICE: 'warning',
  DRAFT: 'info',
  EXITED: 'neutral',
  DISABLED: 'danger',
  INVITED: 'info',
  // Attendance days
  PRESENT: 'success',
  HALF_DAY: 'warning',
  ABSENT: 'danger',
  WEEKLY_OFF: 'neutral',
  HOLIDAY: 'info',
  PAID_LEAVE: 'info',
  LOP_LEAVE: 'danger',
  ON_DUTY: 'info',
  WFH: 'info',
  MATERNITY: 'info',
  // Payroll runs
  COMPUTING: 'info',
  COMPUTED: 'info',
  PENDING_APPROVAL: 'warning',
  APPROVED: 'success',
  LOCKED: 'success',
  FAILED: 'danger',
  VOIDED: 'neutral',
  SUPERSEDED: 'neutral',
  // Payslip release
  GENERATED: 'info',
  QUEUED: 'info',
  SENT: 'success',
  HELD: 'warning',
  // Statutory
  PENDING: 'warning',
  FILED: 'success',
  FILED_WITH_DIFFERENCE: 'warning',
  OVERDUE: 'danger',
  DUE: 'warning',
  PAID: 'success',
  // Requests and documents
  REJECTED: 'danger',
  RESOLVED: 'success',
  VERIFIED: 'success',
  NOT_VERIFIED: 'danger',
  REVOKED: 'danger',
  EXPIRED: 'danger',
};

const SPECIAL_LABEL: Record<string, string> = {
  HALF_DAY: 'Half day',
  WEEKLY_OFF: 'Weekly off',
  PAID_LEAVE: 'Paid leave',
  LOP_LEAVE: 'LOP leave',
  ON_DUTY: 'On duty',
  WFH: 'Work from home',
  PENDING_APPROVAL: 'Pending approval',
  FILED_WITH_DIFFERENCE: 'Filed with difference',
  NOT_VERIFIED: 'Not verified',
};

const ICON = 'h-3.5 w-3.5 shrink-0';

/**
 * Icons only where the icon says something the colour and the word do not:
 * work in progress, waiting, refused, verified, locked. A check on every
 * success state would be noise, and the word is always there.
 */
const STATUS_ICON: Record<string, ReactNode> = {
  COMPUTING: <Loader2 className={`${ICON} animate-spin`} strokeWidth={1.75} />,
  PENDING_APPROVAL: <Clock className={ICON} strokeWidth={1.75} />,
  PENDING: <Clock className={ICON} strokeWidth={1.75} />,
  QUEUED: <Clock className={ICON} strokeWidth={1.75} />,
  FAILED: <XCircle className={ICON} strokeWidth={1.75} />,
  REJECTED: <XCircle className={ICON} strokeWidth={1.75} />,
  OVERDUE: <AlertTriangle className={ICON} strokeWidth={1.75} />,
  VERIFIED: <ShieldCheck className={ICON} strokeWidth={1.75} />,
  NOT_VERIFIED: <ShieldAlert className={ICON} strokeWidth={1.75} />,
  LOCKED: <Lock className={ICON} strokeWidth={1.75} />,
};

/** An enum rendered for a human: FILED → Filed, PENDING_APPROVAL → Pending approval. */
export function statusLabel(status: string): string {
  if (SPECIAL_LABEL[status]) return SPECIAL_LABEL[status];
  const words = status.replace(/_/g, ' ').toLowerCase();
  return words.charAt(0).toUpperCase() + words.slice(1);
}

export interface StatusBadgeProps {
  status: string;
  /** Override the humanised label when the domain has its own word. */
  label?: string;
  /** Override the tone when the status means something different in context. */
  tone?: BadgeTone;
}

/**
 * One status badge for the whole product.
 *
 * The tone comes from the shared vocabulary above; an unknown status is
 * neutral rather than guessed at, and a caller with domain context can pass a
 * tone. The label defaults to the humanised enum - the text the API sent, with
 * underscores turned into words, never reinvented.
 */
export function StatusBadge({ status, label, tone }: StatusBadgeProps) {
  return (
    <Badge tone={tone ?? STATUS_TONE[status] ?? 'neutral'} icon={STATUS_ICON[status]}>
      {label ?? statusLabel(status)}
    </Badge>
  );
}
