'use client';

import { rupeesToPaise } from '@/lib/money';

export interface MoneyFieldProps {
  id: string;
  label: string;
  /** The rupee text exactly as typed. */
  value: string;
  onChange: (value: string) => void;
  error?: string;
  hint?: string;
  disabled?: boolean;
  placeholder?: string;
}

/**
 * A rupee input that shows the exact paise value it will send.
 *
 * A person types rupees; the API takes integer paise. The conversion is
 * BigInt string arithmetic (`lib/money`), never a float, and the exact paise
 * value is echoed under the field so a 100x mistake is visible before saving.
 */
export function MoneyField({
  id,
  label,
  value,
  onChange,
  error,
  hint,
  disabled,
  placeholder = '0.00',
}: MoneyFieldProps) {
  const trimmed = value.trim();
  const paise = trimmed ? rupeesToPaise(trimmed) : null;
  return (
    <div className="mb-3">
      <label htmlFor={id} className="label">
        {label}
      </label>
      <div className="relative">
        <span
          className="pointer-events-none absolute left-2.5 top-1/2 -translate-y-1/2 text-sm text-[var(--muted)]"
          aria-hidden
        >
          ₹
        </span>
        <input
          id={id}
          className={`input pl-6 mono ${error ? 'border-[var(--danger)]' : ''}`.trim()}
          inputMode="decimal"
          autoComplete="off"
          value={value}
          onChange={(e) => onChange(e.target.value)}
          disabled={disabled}
          placeholder={placeholder}
          aria-invalid={!!error}
          aria-describedby={`${id}-help`}
        />
      </div>
      <p id={`${id}-help`} className="mt-1 text-xs">
        {error ? (
          <span className="text-[var(--danger)]">{error}</span>
        ) : trimmed && paise === null ? (
          <span className="text-[var(--danger)]">Enter rupees like 24000 or 24000.50</span>
        ) : trimmed && paise ? (
          <span className="muted mono">= {paise} paise</span>
        ) : hint ? (
          <span className="text-[var(--muted)]">{hint}</span>
        ) : null}
      </p>
    </div>
  );
}
