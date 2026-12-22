/**
 * The notification catalogue.
 *
 * Every message the product sends to a person is written HERE, once, in
 * plain words. A producer says WHAT happened ("a leave request was
 * approved"); this file says what that looks like to the person who has to
 * read it.
 *
 * THE RULES THE TEMPLATES FOLLOW
 *
 *   - No raw enums. The reader never sees APPROVED, PENDING_APPROVAL or
 *     PAID_LEAVE; they see "approved" and "paid leave".
 *   - No UUIDs. The reader sees the person's name, the month and the dates.
 *   - No money as a float. A rupee amount is carried as paise (a string of
 *     digits) and formatted here, exactly, from the bigint.
 *   - Every message says what happened and what it means for the reader.
 *
 * The catalogue is also the list of CATEGORIES a person can turn on and off,
 * so adding a message means adding a category in exactly one place.
 */
import { dayStatusLabel } from './notification-text.js';

/** The decision a request ended with. */
export type NotificationDecision = 'APPROVED' | 'REJECTED';

export const NOTIFICATION_CATEGORIES = [
  'LEAVE_DECIDED',
  'REGULARIZATION_DECIDED',
  'PAYROLL_READY_FOR_APPROVAL',
  'PAYSLIP_RELEASED',
  'DOCUMENT_PENDING',
  'DECLARATION_WINDOW',
] as const;

export type NotificationCategory = (typeof NOTIFICATION_CATEGORIES)[number];

export interface LeaveDecidedPayload {
  /** The person's name - never their id. */
  employeeName: string;
  decision: NotificationDecision;
  /** The leave type's own name, e.g. "Casual leave". */
  leaveTypeName: string;
  /** Whole days. A half day is not a thing in this model. */
  days: number;
  /** The period, already in words: "12-13 Apr 2026". */
  period: string;
  /** The reason a rejection carries. Null on an approval. */
  reason?: string | null;
}

export interface RegularizationDecidedPayload {
  employeeName: string;
  decision: NotificationDecision;
  /** The day, already in words: "12 Apr 2026". */
  date: string;
  /**
   * The day status the correction asks for.
   *
   * The raw value ("PRESENT"): the template writes the word, so the message
   * never shows a person an enum.
   */
  requestedStatus: string;
  /** Why the request was raised. */
  requestReason?: string | null;
  /** The note the approver left, when there is one. */
  reason?: string | null;
}

export interface PayrollReadyPayload {
  /** The month, in words: "April 2026". */
  periodLabel: string;
  /** The legal entity the run covers. */
  entityName: string;
  /** Who prepared the run. */
  preparedBy: string;
  /** Blockers: things that REFUSE the run. */
  blockers: number;
  /** Warnings: things the approver must acknowledge. */
  warnings: number;
}

export interface PayslipReleasedPayload {
  employeeName: string;
  /** The month, in words: "April 2026". */
  periodLabel: string;
  /** Net pay in paise, as a string of digits. Null when it is not known here. */
  netPayPaise?: string | null;
  /** The day the payslip was released, in words. */
  releasedOn: string;
}

export interface DocumentPendingPayload {
  employeeName: string;
  /** The document's own name: "Aadhaar", "PAN card". */
  documentName: string;
  /** The day it is due, in words. Null when there is no due date. */
  dueOn?: string | null;
}

export type DeclarationWindowState = 'OPEN' | 'CLOSING' | 'CLOSED';

export interface DeclarationWindowPayload {
  employeeName: string;
  /** The assessment year, in words: "Financial year 2026-27". */
  taxYear: string;
  state: DeclarationWindowState;
  /**
   * The day the window closes, in words. Null when the employer opened the
   * window without setting a closing date: the message then does not invent
   * one.
   */
  closesOn?: string | null;
}

export type NotificationPayload =
  | LeaveDecidedPayload
  | RegularizationDecidedPayload
  | PayrollReadyPayload
  | PayslipReleasedPayload
  | DocumentPendingPayload
  | DeclarationWindowPayload;

/** What a template produces: the subject line and the body. */
export interface RenderedNotification {
  subject: string;
  body: string;
}

export interface NotificationTemplate {
  category: NotificationCategory;
  /** The category as a person reads it: "Leave decided". */
  label: string;
  /** One line saying what this message is about. */
  description: string;
  /** The channel this message goes on unless the reader chose another. */
  defaultChannel: 'EMAIL';
  render: (payload: NotificationPayload) => RenderedNotification;
}

/**
 * Paise to rupees, exactly.
 *
 * The amount is a string of digits (the shape the API sends money in), and it
 * is converted with BigInt - never a float, because a float loses a paisa and
 * a payslip that is one paisa wrong is a payslip nobody trusts.
 */
export function paiseToRupees(paise: string | null | undefined): string {
  if (paise === null || paise === undefined) return '';
  const digits = String(paise).trim().replace(/[^0-9]/g, '');
  if (digits.length === 0) return '';
  const padded = digits.padStart(3, '0');
  const whole = padded.slice(0, -2);
  const fraction = padded.slice(-2);
  return `₹${groupIndian(whole)}.${fraction}`;
}

/** Indian digit grouping: 12,34,567. */
function groupIndian(whole: string): string {
  if (whole.length <= 3) return whole;
  const last3 = whole.slice(-3);
  const rest = whole.slice(0, -3);
  return `${rest.replace(/\B(?=(\d{2})+(?!\d))/g, ',')},${last3}`;
}

function dayCount(days: number): string {
  return `${days} day${days === 1 ? '' : 's'}`;
}

function withReason(body: string, reason: string | null | undefined): string {
  const text = typeof reason === 'string' ? reason.trim() : '';
  if (text.length === 0) return body;
  return `${body}\n\nReason: ${text}`;
}

/**
 * The catalogue.
 *
 * Each entry is the WHOLE message: a subject a person can scan in a list and
 * a body that says what happened and what to do about it. A producer never
 * writes message text.
 */
export const NOTIFICATION_TEMPLATES: Record<NotificationCategory, NotificationTemplate> = {
  LEAVE_DECIDED: {
    category: 'LEAVE_DECIDED',
    label: 'Leave decided',
    description: 'A leave request you raised was approved or rejected.',
    defaultChannel: 'EMAIL',
    render: (payload) => {
      const p = payload as LeaveDecidedPayload;
      const approved = p.decision === 'APPROVED';
      const subject = approved
        ? `${p.leaveTypeName} approved`
        : `${p.leaveTypeName} rejected`;
      const headline = approved
        ? `Your ${p.leaveTypeName.toLowerCase()} request for ${dayCount(p.days)} (${p.period}) has been approved.`
        : `Your ${p.leaveTypeName.toLowerCase()} request for ${dayCount(p.days)} (${p.period}) has been rejected.`;
      const body = approved
        ? `${headline}\n\nThe days are marked as paid leave and the balance has been updated.`
        : withReason(headline, p.reason);
      return { subject, body };
    },
  },

  REGULARIZATION_DECIDED: {
    category: 'REGULARIZATION_DECIDED',
    label: 'Attendance correction decided',
    description: 'A correction to an attendance day you raised was approved or rejected.',
    defaultChannel: 'EMAIL',
    render: (payload) => {
      const p = payload as RegularizationDecidedPayload;
      const approved = p.decision === 'APPROVED';
      const status = dayStatusLabel(p.requestedStatus);
      const subject = approved ? 'Attendance correction approved' : 'Attendance correction rejected';
      const headline = approved
        ? `Your attendance correction for ${p.date} (${status}) has been approved.`
        : `Your attendance correction for ${p.date} (${status}) has been rejected.`;
      const body = approved
        ? `${headline}\n\nThe day now reads ${status}, and the payroll for that month will use it.`
        : withReason(headline, p.reason);
      return { subject, body };
    },
  },

  PAYROLL_READY_FOR_APPROVAL: {
    category: 'PAYROLL_READY_FOR_APPROVAL',
    label: 'Payroll ready for approval',
    description: 'A payroll run is computed and waiting for a second person to approve it.',
    defaultChannel: 'EMAIL',
    render: (payload) => {
      const p = payload as PayrollReadyPayload;
      const subject = `Payroll for ${p.periodLabel} is ready for approval`;
      const lines = [
        `The payroll for ${p.periodLabel} (${p.entityName}) has been computed and is waiting for approval.`,
        `It was prepared by ${p.preparedBy}.`,
      ];
      if (p.blockers > 0) {
        lines.push(
          `There ${p.blockers === 1 ? 'is 1 blocker' : `are ${p.blockers} blockers`} to clear before it can be approved.`,
        );
      }
      if (p.warnings > 0) {
        lines.push(
          `There ${p.warnings === 1 ? 'is 1 warning' : `are ${p.warnings} warnings`} to acknowledge.`,
        );
      }
      return { subject, body: lines.join('\n\n') };
    },
  },

  PAYSLIP_RELEASED: {
    category: 'PAYSLIP_RELEASED',
    label: 'Payslip released',
    description: 'Your payslip for the month has been released.',
    defaultChannel: 'EMAIL',
    render: (payload) => {
      const p = payload as PayslipReleasedPayload;
      const subject = `Your payslip for ${p.periodLabel} is ready`;
      const net = paiseToRupees(p.netPayPaise);
      const lines = [
        `Your payslip for ${p.periodLabel} has been released and is available in the self-service portal.`,
      ];
      if (net.length > 0) lines.push(`Net pay: ${net}`);
      lines.push(`Released on ${p.releasedOn}.`);
      return { subject, body: lines.join('\n\n') };
    },
  },

  DOCUMENT_PENDING: {
    category: 'DOCUMENT_PENDING',
    label: 'Document pending',
    description: 'A document you have to provide is still outstanding.',
    defaultChannel: 'EMAIL',
    render: (payload) => {
      const p = payload as DocumentPendingPayload;
      const subject = `${p.documentName} is still pending`;
      const lines = [
        `Your ${p.documentName} has not been uploaded yet, so your record is not complete.`,
      ];
      if (p.dueOn) lines.push(`It is due on ${p.dueOn}.`);
      lines.push('Upload it from your onboarding checklist in the self-service portal.');
      return { subject, body: lines.join('\n\n') };
    },
  },

  DECLARATION_WINDOW: {
    category: 'DECLARATION_WINDOW',
    label: 'Tax declaration window',
    description: 'The window to declare your tax is open, closing, or closed.',
    defaultChannel: 'EMAIL',
    render: (payload) => {
      const p = payload as DeclarationWindowPayload;
      const lines: string[] = [];
      let subject: string;
      if (p.state === 'OPEN') {
        subject = `Tax declaration for ${p.taxYear} is open`;
        lines.push(`The tax declaration window for ${p.taxYear} is open.`);
        if (p.closesOn) lines.push(`Declare your investments by ${p.closesOn}.`);
        else lines.push('Your payroll team will tell you when it closes.');
      } else if (p.state === 'CLOSING') {
        if (p.closesOn) {
          subject = `Tax declaration for ${p.taxYear} closes on ${p.closesOn}`;
          lines.push(`The tax declaration window for ${p.taxYear} closes on ${p.closesOn}.`);
        } else {
          subject = `Tax declaration for ${p.taxYear} closes soon`;
          lines.push(`The tax declaration window for ${p.taxYear} is closing soon.`);
        }
      } else {
        subject = `Tax declaration for ${p.taxYear} is closed`;
        lines.push(`The tax declaration window for ${p.taxYear} is closed.`);
        lines.push('A declaration made after the window closed needs your payroll team\'s help.');
      }
      lines.push('You can declare from the self-service portal.');
      return { subject, body: lines.join('\n\n') };
    },
  },
};

/** The label of a category, for a screen or a message. */
export function categoryLabel(category: NotificationCategory): string {
  return NOTIFICATION_TEMPLATES[category]?.label ?? category;
}
