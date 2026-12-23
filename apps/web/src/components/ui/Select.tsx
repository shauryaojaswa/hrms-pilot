'use client';
import type { SelectHTMLAttributes } from 'react';
import { ChevronDown } from 'lucide-react';

export interface SelectOption {
  value: string;
  label: string;
}

export interface SelectProps extends SelectHTMLAttributes<HTMLSelectElement> {
  label?: string;
  options: SelectOption[];
  error?: string;
}

/**
 * The one select. Native on purpose: it is keyboard-correct on every platform
 * and on a phone it opens the picker the person already knows. The chevron is
 * drawn by us so the control looks like the rest of the kit.
 */
export function Select({ label, options, error, id, className, ...rest }: SelectProps) {
  const selectId = id ?? (label ? `select-${label.replace(/\s+/g, '-').toLowerCase()}` : undefined);
  const errorId = selectId ? `${selectId}-error` : undefined;
  return (
    <div className="mb-3">
      {label && (
        <label htmlFor={selectId} className="label">
          {label}
        </label>
      )}
      <div className="relative">
        <select
          id={selectId}
          className={`input appearance-none pr-8 ${error ? 'border-[var(--danger)]' : ''} ${className ?? ''}`.trim()}
          aria-invalid={!!error}
          aria-describedby={error && errorId ? errorId : undefined}
          {...rest}
        >
          {options.map((o) => (
            <option key={o.value} value={o.value}>
              {o.label}
            </option>
          ))}
        </select>
        <ChevronDown
          aria-hidden
          className="pointer-events-none absolute right-2.5 top-1/2 h-4 w-4 -translate-y-1/2 text-[var(--muted)]"
          strokeWidth={1.75}
        />
      </div>
      {error && (
        <p id={errorId} className="mt-1 text-xs text-[var(--danger)]">
          {error}
        </p>
      )}
    </div>
  );
}
