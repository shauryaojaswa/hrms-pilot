'use client';

import Link from 'next/link';
import type {
  InputHTMLAttributes,
  ReactNode,
  TextareaHTMLAttributes,
} from 'react';
import { Badge } from '@/components/ui/Badge';
import { Button } from '@/components/ui/Button';
import { rupeesToPaise } from './money';
import type { EmployeeStatus } from './types';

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
 * A rupee input that shows the exact paise value it will send. Conversion is
 * BigInt string arithmetic in money.ts; the input text is never parsed as a
 * float.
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

// ── Display ───────────────────────────────────────────────────────────────

const STATUS_TONE: Record<EmployeeStatus, 'success' | 'warning' | 'info' | 'neutral'> = {
  ACTIVE: 'success',
  NOTICE: 'warning',
  DRAFT: 'info',
  EXITED: 'neutral',
};

export function StatusBadge({ status }: { status: EmployeeStatus }) {
  const label = status.charAt(0) + status.slice(1).toLowerCase();
  return <Badge tone={STATUS_TONE[status] ?? 'neutral'}>{label}</Badge>;
}

export function KeyValue({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div className="min-w-0">
      <dt className="text-xs text-[var(--muted)]">{label}</dt>
      <dd className="truncate text-sm">{children}</dd>
    </div>
  );
}

// ── Navigation ────────────────────────────────────────────────────────────

export interface PageHeaderProps {
  title: string;
  subtitle?: ReactNode;
  actions?: ReactNode;
  backHref?: string;
  backLabel?: string;
}

export function PageHeader({ title, subtitle, actions, backHref, backLabel = 'Back' }: PageHeaderProps) {
  return (
    <div className="flex flex-wrap items-start justify-between gap-3">
      <div className="min-w-0">
        {backHref && (
          <Link
            href={backHref}
            className="text-xs text-[var(--muted)] hover:text-[var(--text)] hover:underline focus-visible:outline-2 focus-visible:outline-[var(--accent)]"
          >
            ← {backLabel}
          </Link>
        )}
        <h1 className="truncate text-xl font-semibold">{title}</h1>
        {subtitle && <p className="text-xs text-[var(--muted)]">{subtitle}</p>}
      </div>
      {actions && <div className="flex flex-wrap items-center gap-2">{actions}</div>}
    </div>
  );
}

export interface PaginationProps {
  page: number;
  pageSize: number;
  total: number;
  onPage: (page: number) => void;
}

export function Pagination({ page, pageSize, total, onPage }: PaginationProps) {
  const pages = Math.max(1, Math.ceil(total / pageSize));
  const from = total === 0 ? 0 : (page - 1) * pageSize + 1;
  const to = Math.min(total, page * pageSize);
  return (
    <div className="flex flex-wrap items-center justify-between gap-2 text-sm">
      <span className="text-[var(--muted)]">
        {total === 0 ? 'No results' : `Showing ${from}–${to} of ${total}`}
      </span>
      <div className="flex items-center gap-2">
        <Button variant="secondary" size="sm" disabled={page <= 1} onClick={() => onPage(page - 1)}>
          Previous
        </Button>
        <span className="mono text-xs text-[var(--muted)]">
          Page {page} of {pages}
        </span>
        <Button variant="secondary" size="sm" disabled={page >= pages} onClick={() => onPage(page + 1)}>
          Next
        </Button>
      </div>
    </div>
  );
}
