/**
 * The month a payroll run pays, in words.
 *
 * A payroll manager asks "which month?" before anything else. The run id
 * (`941a7103-8e39-...`) says nothing; "November 2026" says everything. The
 * API sends the run's period (periodYear / periodMonth), so the screen never
 * has to guess from a date string.
 */

const MONTHS = [
  'January',
  'February',
  'March',
  'April',
  'May',
  'June',
  'July',
  'August',
  'September',
  'October',
  'November',
  'December',
] as const;

/**
 * The month a payroll run pays, in words.
 *
 * A payroll manager asks "which month?" before anything else. The run id
 * (`941a7103-8e39-...`) says nothing; "November 2026" says everything. The
 * API sends the run's period (periodYear / periodMonth), so the screen never
 * has to guess from a date string.
 *
 * The month NAME comes from the shared formatter in lib/format - there is
 * already one, and a second copy of "November" is how two screens end up
 * disagreeing.
 */
import { monthLabel } from '@/lib/format';

export { monthLabel };

/** The same, for anything that carries the run's period. */
export function periodLabel(run: {
  periodYear?: number;
  periodMonth?: number;
}): string {
  if (!run.periodYear || !run.periodMonth) return '';
  return monthLabel(run.periodYear, run.periodMonth);
}

/**
 * Whether a run can be approved, and why not when it cannot.
 *
 * These mirror the API's own rules exactly - the API refuses a run that is
 * not COMPUTED or PENDING_APPROVAL, and refuses a lock on anything but an
 * APPROVED run. The screen must not offer a button the API will refuse, and
 * when it cannot, it must say WHY rather than greying out a mystery.
 */
export function approveGate(run: {
  status: string;
}): { allowed: boolean; reason: string } {
  const status = run.status;
  if (status === 'COMPUTED' || status === 'PENDING_APPROVAL') {
    return { allowed: true, reason: '' };
  }
  if (status === 'COMPUTING') {
    return { allowed: false, reason: 'This run is still being computed.' };
  }
  if (status === 'APPROVED') {
    return { allowed: false, reason: 'This run is already approved.' };
  }
  if (status === 'LOCKED') {
    return { allowed: false, reason: 'This run is locked and pays are released.' };
  }
  if (status === 'FAILED') {
    return { allowed: false, reason: 'This run failed. Fix the blockers and run it again.' };
  }
  if (status === 'VOIDED') {
    return { allowed: false, reason: 'This run was voided.' };
  }
  return { allowed: false, reason: `A run that is ${status} cannot be approved.` };
}

/** Whether a run can be locked, and why not when it cannot. */
export function lockGate(run: {
  status: string;
  blockers?: unknown[];
}): { allowed: boolean; reason: string } {
  const status = run.status;
  const blockers = (run.blockers ?? []).length;
  if (status !== 'APPROVED') {
    if (status === 'LOCKED') {
      return { allowed: false, reason: 'This run is already locked.' };
    }
    if (status === 'COMPUTED' || status === 'PENDING_APPROVAL') {
      return { allowed: false, reason: 'Approve the run before locking it.' };
    }
    if (status === 'COMPUTING') {
      return { allowed: false, reason: 'This run is still being computed.' };
    }
    if (status === 'FAILED') {
      return { allowed: false, reason: 'This run failed. Fix the blockers and run it again.' };
    }
    return { allowed: false, reason: `A run that is ${status} cannot be locked.` };
  }
  if (blockers > 0) {
    return {
      allowed: false,
      reason: `This run has ${blockers} blocker${blockers === 1 ? '' : 's'}. A run with blockers cannot be locked.`,
    };
  }
  return { allowed: true, reason: '' };
}
