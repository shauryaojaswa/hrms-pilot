'use client';
import type { SelectHTMLAttributes, ReactNode } from 'react';

export interface SelectOption { value: string; label: string; }

export interface SelectProps extends SelectHTMLAttributes<HTMLSelectElement> {
  label?: string;
  options: SelectOption[];
  error?: string;
}

export function Select({ label, options, error, id, className, ...rest }: SelectProps) {
  const selectId = id ?? (label ? `select-${label.replace(/\s+/g, '-').toLowerCase()}` : undefined);
  return (
    <div className="mb-3">
      {label && <label htmlFor={selectId} className="label">{label}</label>}
      <select id={selectId} className={`input ${error ? 'border-[var(--danger)]' : ''} ${className ?? ''}`.trim()} aria-invalid={!!error} {...rest}>
        {options.map((o) => <option key={o.value} value={o.value}>{o.label}</option>)}
      </select>
      {error && <p className="mt-1 text-xs text-[var(--danger)]">{error}</p>}
    </div>
  );
}