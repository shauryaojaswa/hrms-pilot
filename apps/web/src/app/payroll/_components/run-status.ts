/**
 * Every state a payroll run can be in.
 *
 * These are the states the DATABASE allows - the payroll_runs.status CHECK,
 * last set in db/migrations/0026_worker_payroll_runs.sql - and therefore every
 * state the API can return.
 *
 * The filter used to leave FAILED out, so the one run that actually needed a
 * manager's attention could not be filtered for. A filter that cannot name a
 * state is a filter that lies: it says "no runs" when the answer is "one run,
 * and it failed".
 */
export const RUN_STATUSES = [
  'DRAFT',
  'COMPUTING',
  'COMPUTED',
  'PENDING_APPROVAL',
  'APPROVED',
  'LOCKED',
  'FAILED',
  'VOIDED',
  'SUPERSEDED',
] as const;

export type RunStatus = (typeof RUN_STATUSES)[number];
