'use client';

import { Field } from '@/components/ui/Field';
import { Skeleton } from '@/components/ui/Skeleton';

/** The employee fields the picker needs from GET /v1/employees. */
export interface Leaver {
  id: string;
  employeeCode: string;
  fullName: string;
  status: string;
  dateOfExit?: string;
  noticePeriodDays?: number;
}

/** What the manager records for one employee on a settlement run. */
export interface SettlementRow {
  noticePayDays: string;
  leaveEncashmentDays: string;
}

export interface SettlementPickerProps {
  leavers: Leaver[];
  loading: boolean;
  error: string | null;
  onRetry: () => void;
  selected: ReadonlySet<string>;
  onToggle: (employeeId: string, checked: boolean) => void;
  rows: Record<string, SettlementRow>;
  onRowChange: (employeeId: string, patch: Partial<SettlementRow>) => void;
}

/**
 * Choose who is being settled and record what is payable to each.
 *
 * A settlement run NEVER defaults to everyone on the payroll: only the
 * employees ticked here are settled. Notice pay days are a decision, not a
 * derived number: the employee's contractual notice period is a hint, and an
 * empty box means "not recorded" (the engine warns and pays nothing) while 0
 * means notice was served. Leave encashment is left empty to pay the
 * encashable leave balance from the ledger as on the exit date, or typed to
 * override it.
 */
export function SettlementPicker({
  leavers,
  loading,
  error,
  onRetry,
  selected,
  onToggle,
  rows,
  onRowChange,
}: SettlementPickerProps) {
  if (loading) {
    return (
      <div className="space-y-2" aria-busy="true">
        <Skeleton className="h-10 w-full" />
        <Skeleton className="h-10 w-full" />
      </div>
    );
  }

  if (error) {
    return (
      <div className="rounded-lg border border-[var(--warning-border)] bg-[var(--warning-bg)] px-4 py-3 text-sm text-[var(--warning-text)]">
        <p>{error}</p>
        <button
          type="button"
          onClick={onRetry}
          className="mt-1 inline-flex min-h-6 items-center text-xs underline"
        >
          Try again
        </button>
      </div>
    );
  }

  if (leavers.length === 0) {
    return (
      <p className="text-sm text-[var(--muted)]">
        No employees are marked Notice or Exited. Mark the employee&apos;s status and exit date on
        their record first, then create the settlement run.
      </p>
    );
  }

  return (
    <div className="space-y-3">
      <p className="text-xs text-[var(--muted)]">
        Settlement runs settle only the employees ticked here - never the whole payroll.
      </p>
      <ul className="space-y-2">
        {leavers.map((employee) => {
          const checked = selected.has(employee.id);
          const row = rows[employee.id] ?? { noticePayDays: '', leaveEncashmentDays: '' };
          const inputId = `settle-${employee.id}`;
          return (
            <li
              key={employee.id}
              className="rounded-lg border border-[var(--border)] px-3 py-2"
            >
              <label htmlFor={inputId} className="flex min-h-6 cursor-pointer items-start gap-2">
                <input
                  id={inputId}
                  type="checkbox"
                  className="mt-1"
                  checked={checked}
                  onChange={(e) => onToggle(employee.id, e.target.checked)}
                />
                <span className="text-sm">
                  <span className="font-medium">{employee.fullName}</span>{' '}
                  <span className="mono text-xs text-[var(--muted)]">{employee.employeeCode}</span>
                  <span className="block text-xs text-[var(--muted)]">
                    {employee.status === 'NOTICE' ? 'Notice' : 'Exited'}
                    {employee.dateOfExit ? `, exit ${employee.dateOfExit}` : ''}
                    {employee.noticePeriodDays !== undefined && employee.noticePeriodDays !== null
                      ? `, contractual notice ${employee.noticePeriodDays} days`
                      : ', no contractual notice recorded'}
                  </span>
                </span>
              </label>
              {checked && (
                <div className="mt-2 grid grid-cols-1 gap-x-4 sm:grid-cols-2">
                  <Field
                    id={`notice-pay-${employee.id}`}
                    label="Notice pay days"
                    type="number"
                    min={0}
                    max={1000}
                    step="0.5"
                    value={row.noticePayDays}
                    onChange={(e) => onRowChange(employee.id, { noticePayDays: e.target.value })}
                    hint={
                      employee.noticePeriodDays !== undefined && employee.noticePeriodDays !== null
                        ? `Contractual notice is ${employee.noticePeriodDays} days. Enter days payable in lieu; 0 if notice was served. Leave blank to warn instead of paying.`
                        : 'Enter days payable in lieu; 0 if notice was served. Leave blank to warn instead of paying.'
                    }
                  />
                  <Field
                    id={`leave-encash-${employee.id}`}
                    label="Leave encashment days (optional)"
                    type="number"
                    min={0}
                    max={1000}
                    step="0.5"
                    value={row.leaveEncashmentDays}
                    onChange={(e) =>
                      onRowChange(employee.id, { leaveEncashmentDays: e.target.value })
                    }
                    hint="Leave blank to pay the encashable leave balance from the leave ledger as on the exit date. Enter 0 to pay nothing."
                  />
                </div>
              )}
            </li>
          );
        })}
      </ul>
    </div>
  );
}
