/**
 * The words an employee reads for the states the API sends.
 *
 * An employee surface never shows a raw enum: `NOTICE` is "On notice",
 * `ACKNOWLEDGED` is "Accepted", `SUPERSEDED` is "Replaced by a newer upload".
 * The mappings live here, once, so two self pages cannot describe the same
 * state with two different words.
 */
import type { BadgeTone } from '@/components/ui/Badge';
import { formatDate } from '@/lib/format';
import { UPLOAD_TYPE_OPTIONS } from './self-documents';

/** A last-resort human form of an enum: `PENDING_APPROVAL` → `Pending approval`. */
function humanize(value: string | null | undefined): string {
  const words = String(value ?? '')
    .replace(/[_-]+/g, ' ')
    .trim()
    .toLowerCase();
  if (words.length === 0) return 'Unknown';
  return words.charAt(0).toUpperCase() + words.slice(1);
}

const EMPLOYEE_STATUS: Record<string, string> = {
  DRAFT: 'Draft',
  ACTIVE: 'Active',
  NOTICE: 'On notice',
  EXITED: 'Exited',
};

/** The employee's own record status. */
export function employeeStatusLabel(status: string | null | undefined): string {
  const key = String(status ?? '');
  return EMPLOYEE_STATUS[key] ?? humanize(key);
}

const LETTER_KIND: Record<string, string> = {
  OFFER: 'Offer letter',
};

/** The kind of letter, in words. */
export function letterKindLabel(kind: string | null | undefined): string {
  const key = String(kind ?? '');
  return LETTER_KIND[key] ?? 'Letter';
}

export interface StatusView {
  label: string;
  tone: BadgeTone;
}

/**
 * A letter's state.
 *
 * "Accepted" is the only state that means the employee acted; everything
 * else is waiting for them, and says so - never a success tone.
 */
export function letterStatusLabel(status: string | null | undefined): StatusView {
  switch (String(status ?? '')) {
    case 'ACKNOWLEDGED':
      return { label: 'Accepted', tone: 'success' };
    case 'ESIGNED':
      return { label: 'Electronically signed - waiting for your acceptance', tone: 'warning' };
    case 'GENERATED':
      return { label: 'Waiting for your acceptance', tone: 'warning' };
    default:
      return { label: humanize(status), tone: 'neutral' };
  }
}

/** A leave request's state. */
export function leaveStatusLabel(status: string | null | undefined): StatusView {
  switch (String(status ?? '')) {
    case 'PENDING':
      return { label: 'Waiting for approval', tone: 'warning' };
    case 'APPROVED':
      return { label: 'Approved', tone: 'success' };
    case 'REJECTED':
      return { label: 'Rejected', tone: 'danger' };
    case 'CANCELLED':
      return { label: 'Cancelled', tone: 'neutral' };
    default:
      return { label: humanize(status), tone: 'neutral' };
  }
}

/** A document row's life state - never a verification. */
export function documentStatusLabel(status: string | null | undefined): string {
  switch (String(status ?? '')) {
    case 'PENDING_UPLOAD':
      return 'Upload in progress';
    case 'UPLOADED':
      return 'On file';
    case 'SUPERSEDED':
      return 'Replaced by a newer upload';
    case 'WITHDRAWN':
      return 'Withdrawn';
    default:
      return humanize(status);
  }
}

/** The document type, in the same words the upload picker uses. */
export function documentTypeLabel(type: string | null | undefined): string {
  const key = String(type ?? '');
  return UPLOAD_TYPE_OPTIONS.find((option) => option.value === key)?.label ?? humanize(key);
}

/** "2.5 days" - a count, Indian grouping, never a raw numeric string. */
export function daysLabel(value: string | number | null | undefined): string {
  const days = Number(value ?? 0);
  if (!Number.isFinite(days)) return '0 days';
  const text = new Intl.NumberFormat('en-IN', { maximumFractionDigits: 2 }).format(days);
  return `${text} ${days === 1 ? 'day' : 'days'}`;
}

/** "22 Dec 2026" or "22 Dec 2026 to 24 Dec 2026", en-IN. */
export function dateRange(start: string | null | undefined, end: string | null | undefined): string {
  if (!start) return 'Dates not recorded';
  if (!end || end === start) return formatDate(start);
  return `${formatDate(start)} to ${formatDate(end)}`;
}

/** "8h 30m" from a minute count; "0m" for nothing. */
export function minutesLabel(minutes: string | number | null | undefined): string {
  const total = Math.max(0, Math.round(Number(minutes ?? 0)));
  if (!Number.isFinite(total)) return '0m';
  const hours = Math.floor(total / 60);
  const rest = total % 60;
  if (hours === 0) return `${rest}m`;
  return rest === 0 ? `${hours}h` : `${hours}h ${rest}m`;
}

/** "1 day" or "0.5 day" - the loss-of-pay weight of an attendance day. */
export function lopLabel(weight: string | number | null | undefined): string {
  const value = Number(weight ?? 0);
  if (!Number.isFinite(value) || value <= 0) return '0 days';
  const text = new Intl.NumberFormat('en-IN', { maximumFractionDigits: 1 }).format(value);
  return `${text} ${value === 1 ? 'day' : 'days'}`;
}

/** The time of an instant, en-IN ("9:32 am"), or null when it has none. */
export function timeLabel(value: string | null | undefined): string | null {
  if (!value) return null;
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return null;
  return date.toLocaleTimeString('en-IN', { hour: 'numeric', minute: '2-digit' });
}

/** The first and last day of a YYYY-MM month, as YYYY-MM-DD. */
export function monthBounds(month: string): { from: string; to: string } {
  const [year, monthNumber] = month.split('-').map(Number);
  const lastDay = new Date(year!, monthNumber!, 0).getDate();
  return { from: `${month}-01`, to: `${month}-${String(lastDay).padStart(2, '0')}` };
}

/** The month a browser is in right now, as YYYY-MM. */
export function currentMonth(): string {
  const now = new Date();
  return `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}`;
}

/** The tax regime, in words. */
export function regimeLabel(regime: string | null | undefined): string {
  switch (String(regime ?? '')) {
    case 'NEW':
      return 'New tax regime';
    case 'OLD':
      return 'Old tax regime';
    default:
      return humanize(regime);
  }
}
