import { statusLabel } from './StatusBadge';

export interface RunStatusStepperProps {
  /** A payroll run status: COMPUTED, PENDING_APPROVAL, APPROVED, LOCKED, FAILED, VOIDED. */
  status: string;
  className?: string;
}

const STEPS = ['COMPUTED', 'PENDING_APPROVAL', 'APPROVED', 'LOCKED'] as const;

/**
 * Where a payroll run is in its life.
 *
 * Computed → Pending approval → Approved → Locked. A FAILED or VOIDED run is
 * not on that path at all, so it says so instead of pretending to be a step.
 * The current step is marked with `aria-current="step"`, not just a colour.
 */
export function RunStatusStepper({ status, className }: RunStatusStepperProps) {
  const current = STEPS.indexOf(status as (typeof STEPS)[number]);
  const stopped = status === 'FAILED' || status === 'VOIDED';
  return (
    <ol
      aria-label="Payroll run status"
      className={`flex flex-wrap items-center gap-2 text-xs ${className ?? ''}`.trim()}
    >
      {STEPS.map((step, index) => {
        const done = !stopped && current > index;
        const active = !stopped && current === index;
        return (
          <li
            key={step}
            aria-current={active ? 'step' : undefined}
            className={`flex items-center gap-2 rounded-full border px-2.5 py-1 ${
              active
                ? 'border-[var(--accent)] bg-[#eff8ff] font-semibold text-[var(--accent)]'
                : done
                  ? 'border-[#abefc6] bg-[#ecfdf3] text-[var(--success)]'
                  : 'border-[var(--border)] text-[var(--muted)]'
            }`}
          >
            <span aria-hidden className="tabular-nums">{done ? '✓' : index + 1}</span>
            {statusLabel(step)}
          </li>
        );
      })}
      {stopped && (
        <li className="rounded-full border border-[#fecdca] bg-[#fef3f2] px-2.5 py-1 font-semibold text-[var(--danger)]">
          {statusLabel(status)}
        </li>
      )}
    </ol>
  );
}
