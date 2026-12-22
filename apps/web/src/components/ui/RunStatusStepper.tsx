import { Check, Loader2, XCircle } from 'lucide-react';
import { formatDateTime } from '@/lib/format';
import { statusLabel } from './StatusBadge';

export interface RunStatusStepperProps {
  /**
   * A payroll run status: DRAFT, COMPUTING, COMPUTED, PENDING_APPROVAL,
   * APPROVED, LOCKED, FAILED, VOIDED.
   */
  status: string;
  className?: string;
  /** When the run was created, so a COMPUTING step can show a clock. */
  startedAt?: string | null;
}

const STEPS = ['COMPUTED', 'PENDING_APPROVAL', 'APPROVED', 'LOCKED'] as const;
const BEFORE = new Set(['DRAFT', 'COMPUTING']);
const ICON = 'h-3.5 w-3.5 shrink-0';

const CHIP = 'flex items-center gap-2 rounded-full border px-2.5 py-1';

/**
 * Where a payroll run is in its life.
 *
 * Computed → Pending approval → Approved → Locked. Three things this used to
 * get wrong, all of them a screen telling a manager something untrue:
 *
 *  - DRAFT and COMPUTING are not on the path at all, so a run that was still
 *    computing showed four grey steps and no state. It now shows its own step,
 *    with a clock when the run says when it started.
 *  - A FAILED or VOIDED run is not a step, so it says so instead of pretending.
 *  - A status this component does not know is shown as itself, never silently
 *    drawn as "nothing has happened".
 *
 * The current step is marked with `aria-current="step"`, not just a colour.
 */
export function RunStatusStepper({ status, className, startedAt }: RunStatusStepperProps) {
  const current = STEPS.indexOf(status as (typeof STEPS)[number]);
  const stopped = status === 'FAILED' || status === 'VOIDED';
  const before = BEFORE.has(status);
  const unknown = !stopped && !before && current === -1;

  return (
    <ol
      aria-label="Payroll run status"
      className={`flex flex-wrap items-center gap-2 text-xs ${className ?? ''}`.trim()}
    >
      {before && (
        <li
          aria-current="step"
          className={`${CHIP} border-[var(--info-border)] bg-[var(--info-bg)] font-semibold text-[var(--info-text)]`}
        >
          {status === 'COMPUTING' ? (
            <Loader2 aria-hidden className={`${ICON} animate-spin`} strokeWidth={1.75} />
          ) : null}
          {statusLabel(status)}
          {status === 'COMPUTING' && startedAt ? (
            <span className="font-normal text-[var(--muted)]"> since {formatDateTime(startedAt)}</span>
          ) : null}
        </li>
      )}
      {STEPS.map((step, index) => {
        const done = !stopped && !before && current > index;
        const active = !stopped && !before && current === index;
        return (
          <li
            key={step}
            aria-current={active ? 'step' : undefined}
            className={`${CHIP} ${
              active
                ? 'border-[var(--accent)] bg-[var(--info-bg)] font-semibold text-[var(--accent)]'
                : done
                  ? 'border-[var(--success-border)] bg-[var(--success-bg)] text-[var(--success-text)]'
                  : 'border-[var(--border)] text-[var(--muted)]'
            }`}
          >
            {done ? (
              <Check aria-hidden className={ICON} strokeWidth={2} />
            ) : (
              <span aria-hidden className="tabular-nums">
                {index + 1}
              </span>
            )}
            {statusLabel(step)}
          </li>
        );
      })}
      {stopped && (
        <li
          className={`${CHIP} border-[var(--danger-border)] bg-[var(--danger-bg)] font-semibold text-[var(--danger-text)]`}
        >
          <XCircle aria-hidden className={ICON} strokeWidth={1.75} />
          {statusLabel(status)}
        </li>
      )}
      {unknown && (
        <li className={`${CHIP} border-[var(--border)] bg-[var(--surface)] font-semibold text-[var(--muted)]`}>
          {statusLabel(status)}
        </li>
      )}
    </ol>
  );
}
