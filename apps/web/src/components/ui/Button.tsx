'use client';
import type { ButtonHTMLAttributes, ReactNode } from 'react';

type Variant = 'primary' | 'secondary' | 'danger' | 'ghost';
type Size = 'sm' | 'md';

export interface ButtonProps extends ButtonHTMLAttributes<HTMLButtonElement> {
  variant?: Variant;
  size?: Size;
  loading?: boolean;
  children: ReactNode;
}

const variantClass: Record<Variant, string> = {
  primary: 'bg-[var(--accent)] text-white border-transparent hover:opacity-90',
  secondary: 'bg-[var(--surface)] text-[var(--text)] border-[var(--border)] hover:bg-[var(--background)]',
  danger: 'bg-[var(--danger)] text-white border-transparent hover:opacity-90',
  ghost: 'bg-transparent text-[var(--text)] border-transparent hover:bg-[var(--background)]',
};

const sizeClass: Record<Size, string> = {
  sm: 'px-2.5 py-1 text-xs',
  md: 'px-3.5 py-2 text-sm',
};

export function Button({ variant = 'primary', size = 'md', loading, disabled, children, className, type, ...rest }: ButtonProps) {
  return (
    <button
      // A button inside a form defaults to submit. Every caller that wants
      // that says so; the rest must not submit a form by accident.
      type={type ?? 'button'}
      className={`inline-flex items-center gap-2 rounded-lg border font-medium transition disabled:opacity-55 disabled:cursor-not-allowed focus-visible:outline-2 focus-visible:outline-[var(--accent)] ${variantClass[variant]} ${sizeClass[size]} ${className ?? ''}`.trim()}
      disabled={disabled || loading}
      aria-busy={loading || undefined}
      {...rest}
    >
      {loading ? <span className="inline-block h-3.5 w-3.5 animate-spin rounded-full border-2 border-current border-t-transparent" aria-hidden /> : null}
      {children}
    </button>
  );
}