/**
 * The disbursement state machine.
 *
 * Pure and total: the service asks this module before every status write, and
 * the unit tests exercise it without a database. The point is the money rule
 * from ADR-006 / the ecosystem design: a batch travels
 *
 *     GENERATED ──send──▶ SENT ──bank confirmation──▶ CONFIRMED
 *                             └──mismatch/returns───▶ RECONCILED
 *     GENERATED/SENT ──bank rejects──▶ FAILED
 *
 * There is deliberately NO edge GENERATED → CONFIRMED. A file that has just
 * been built has not been sent anywhere, so nothing may claim it was paid.
 */

export type BatchStatus = 'GENERATED' | 'SENT' | 'CONFIRMED' | 'FAILED' | 'RECONCILED';
export type LineStatus = 'PENDING' | 'CREDITED' | 'RETURNED';

export const BATCH_TRANSITIONS: Readonly<Record<BatchStatus, readonly BatchStatus[]>> = {
  GENERATED: ['SENT', 'FAILED'],
  SENT: ['CONFIRMED', 'RECONCILED', 'FAILED'],
  // Terminal: a confirmed batch is evidence of money that moved.
  CONFIRMED: [],
  // Terminal for this batch; unmatched lines are handled by a new batch.
  RECONCILED: [],
  FAILED: [],
};

export const LINE_TRANSITIONS: Readonly<Record<LineStatus, readonly LineStatus[]>> = {
  PENDING: ['CREDITED', 'RETURNED'],
  // A line is decided once. A reversal is a new batch / reconciliation entry.
  CREDITED: [],
  RETURNED: [],
};

export class DisbursementTransitionError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'DisbursementTransitionError';
  }
}

export function canTransitionBatch(from: BatchStatus, to: BatchStatus): boolean {
  return BATCH_TRANSITIONS[from].includes(to);
}

export function assertBatchTransition(from: BatchStatus, to: BatchStatus): void {
  if (!canTransitionBatch(from, to)) {
    throw new DisbursementTransitionError(
      `disbursement batch cannot move ${from} → ${to} (allowed: ${BATCH_TRANSITIONS[from].join(', ') || 'none'})`,
    );
  }
}

export function canTransitionLine(from: LineStatus, to: LineStatus): boolean {
  return LINE_TRANSITIONS[from].includes(to);
}

export function assertLineTransition(from: LineStatus, to: LineStatus): void {
  if (!canTransitionLine(from, to)) {
    throw new DisbursementTransitionError(
      `disbursement line cannot move ${from} → ${to} (allowed: ${LINE_TRANSITIONS[from].join(', ') || 'none'})`,
    );
  }
}

export interface LineCounts {
  pending: number;
  credited: number;
  returned: number;
}

/**
 * The batch status implied by its lines after a confirmation/return, or null
 * when the batch stays where it is (SENT, still waiting on some lines).
 */
export function batchStatusAfterLineUpdate(counts: LineCounts): BatchStatus | null {
  if (counts.pending > 0) return null;
  if (counts.credited + counts.returned === 0) return null;
  if (counts.returned > 0) return 'RECONCILED';
  return 'CONFIRMED';
}
