'use client';

import type { InputHTMLAttributes, ReactNode, TextareaHTMLAttributes } from 'react';

/**
 * The employees module's local kit.
 *
 * MoneyField, PageHeader, Pagination and StatusBadge used to live here as
 * copies. They are now the shared components and are re-exported below so
 * every existing import keeps working; only the genuinely local controls
 * (Checkbox, TextArea, KeyValue) are implemented in this file.
 */
export { MoneyField } from '@/components/ui/MoneyField';
export type { MoneyFieldProps } from '@/components/ui/MoneyField';
export { PageHeader } from '@/components/ui/PageHeader';
export type { PageHeaderProps } from '@/components/ui/PageHeader';
export { Pagination } from '@/components/ui/Pagination';
export type { PaginationProps } from '@/components/ui/Pagination';
export { StatusBadge } from '@/components/ui/StatusBadge';

// ── Inputs ────────────────────────────────────────────────────────────────

export interface CheckboxProps extends InputHTMLAttributes<HTMLInputElement> {
  label: string;
  hint?: string;
}

export function Checkbox({ label, hint, id, ...rest }: CheckboxProps) {
  const inputId = id ?? `checkbox-${label.replace(/\s+/g, '-').toLowerCase()}`;
  return (
    <label htmlFor={inputId} className="flex cursor-pointer items-start gap-2 text-sm">
      <input
        id={inputId}
        type="checkbox"
        className="mt-0.5 h-4 w-4 accent-[var(--accent)]"
        {...rest}
      />
      <span>
        <span className="font-medium">{label}</span>
        {hint && <span className="block text-xs text-[var(--muted)]">{hint}</span>}
      </span>
    </label>
  );
}

export interface TextAreaProps extends TextareaHTMLAttributes<HTMLTextAreaElement> {
  label: string;
  error?: string;
  hint?: string;
}

export function TextArea({ label, error, hint, id, className, ...rest }: TextAreaProps) {
  const inputId = id ?? `textarea-${label.replace(/\s+/g, '-').toLowerCase()}`;
  return (
    <div className="mb-3">
      <label htmlFor={inputId} className="label">
        {label}
      </label>
      <textarea
        id={inputId}
        className={`input ${error ? 'border-[var(--danger)]' : ''} ${className ?? ''}`.trim()}
        aria-invalid={!!error}
        {...rest}
      />
      {error && <p className="mt-1 text-xs text-[var(--danger)]">{error}</p>}
      {hint && !error && <p className="mt-1 text-xs text-[var(--muted)]">{hint}</p>}
    </div>
  );
}

// ── Display ───────────────────────────────────────────────────────────────

export function KeyValue({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div className="min-w-0">
      <dt className="text-xs text-[var(--muted)]">{label}</dt>
      <dd className="truncate text-sm">{children}</dd>
    </div>
  );
}
