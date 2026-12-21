'use client';

import { useId } from 'react';
import { monthLabel } from '@/lib/format';

export interface MonthPickerProps {
  /** 'YYYY-MM' */
  value: string;
  onChange: (value: string) => void;
  id?: string;
  /** A visible label. */
  label?: string;
  /** The accessible name when there is no visible label. */
  ariaLabel?: string;
  min?: string;
  max?: string;
  disabled?: boolean;
  className?: string;
}

/**
 * The one month control.
 *
 * Three different ones existed: a raw `YYYY-MM` select, a native
 * `input[type=month]` and a free-text field that accepted `13` or `abc`. This
 * is the native month input (unlimited range, keyboard-friendly) with the
 * month spelled out beside it - "November 2026" - so the value is readable
 * without knowing the ISO format. The value is always 'YYYY-MM'.
 */
export function MonthPicker({
  value,
  onChange,
  id,
  label,
  ariaLabel,
  min,
  max,
  disabled,
  className,
}: MonthPickerProps) {
  const generated = useId();
  const inputId = id ?? generated;
  const [year, month] = value.split('-').map(Number);
  const readable = year && month ? monthLabel(year, month) : '';
  return (
    <div className={className}>
      {label && (
        <label htmlFor={inputId} className="label">
          {label}
        </label>
      )}
      <div className="flex items-center gap-2">
        <input
          id={inputId}
          type="month"
          className="input w-auto"
          value={value}
          min={min}
          max={max}
          disabled={disabled}
          aria-label={label ? undefined : ariaLabel}
          onChange={(event) => {
            if (event.target.value) onChange(event.target.value);
          }}
        />
        {readable && <span className="hidden text-xs text-[var(--muted)] sm:inline">{readable}</span>}
      </div>
    </div>
  );
}
