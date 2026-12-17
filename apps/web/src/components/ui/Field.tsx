'use client';
import type { InputHTMLAttributes, ReactNode } from 'react';

export interface FieldProps extends InputHTMLAttributes<HTMLInputElement> {
  label: string;
  error?: string;
  hint?: string;
}

export function Field({ label, error, hint, id, className, ...rest }: FieldProps) {
  const inputId = id ?? `field-${label.replace(/\s+/g, '-').toLowerCase()}`;
  return (
    <div className="mb-3">
      <label htmlFor={inputId} className="label">{label}</label>
      <input id={inputId} className={`input ${error ? 'border-[var(--danger)]' : ''} ${className ?? ''}`.trim()} aria-invalid={!!error} {...rest} />
      {error && <p className="mt-1 text-xs text-[var(--danger)]">{error}</p>}
      {hint && !error && <p className="mt-1 text-xs text-[var(--muted)]">{hint}</p>}
    </div>
  );
}