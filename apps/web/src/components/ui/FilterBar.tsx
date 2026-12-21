'use client';

import type { ReactNode } from 'react';
import { useId } from 'react';

export interface FilterBarProps {
  children: ReactNode;
  /** Buttons that belong to the filter row, e.g. Clear or Apply. */
  actions?: ReactNode;
  /** How many filter controls sit side by side on a wide screen. */
  columns?: 2 | 3 | 4;
  className?: string;
}

const COLUMNS: Record<NonNullable<FilterBarProps['columns']>, string> = {
  2: 'sm:grid-cols-2',
  3: 'sm:grid-cols-2 lg:grid-cols-3',
  4: 'sm:grid-cols-2 lg:grid-cols-4',
};

/**
 * The one filter row.
 *
 * Every list page re-implemented this with different gaps and different
 * breakpoints. It is a layout, not a form: pages keep their own inputs and
 * their own Card, so the spacing is the same everywhere without forcing a
 * markup change on each page.
 */
export function FilterBar({ children, actions, columns = 4, className }: FilterBarProps) {
  return (
    <div className={`grid grid-cols-1 items-end gap-x-4 ${COLUMNS[columns]} ${className ?? ''}`.trim()}>
      {children}
      {actions && <div className="mb-3 flex flex-wrap items-center gap-2">{actions}</div>}
    </div>
  );
}

export interface SearchInputProps {
  value: string;
  onChange: (value: string) => void;
  label?: string;
  placeholder?: string;
  id?: string;
  className?: string;
}

/** A labelled search field with a clear button, the same on every list. */
export function SearchInput({
  value,
  onChange,
  label = 'Search',
  placeholder = 'Search',
  id,
  className,
}: SearchInputProps) {
  const generated = useId();
  const inputId = id ?? generated;
  return (
    <div className={className}>
      <label htmlFor={inputId} className="label">
        {label}
      </label>
      <div className="relative">
        <input
          id={inputId}
          type="search"
          className="input pr-8"
          value={value}
          placeholder={placeholder}
          autoComplete="off"
          onChange={(event) => onChange(event.target.value)}
        />
        {value && (
          <button
            type="button"
            onClick={() => onChange('')}
            aria-label="Clear search"
            className="absolute right-1.5 top-1/2 -translate-y-1/2 rounded p-1 text-[var(--muted)] hover:text-[var(--text)] focus-visible:outline-2 focus-visible:outline-[var(--accent)]"
          >
            <svg width="12" height="12" viewBox="0 0 16 16" aria-hidden="true">
              <path d="M3 3l10 10M13 3L3 13" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" />
            </svg>
          </button>
        )}
      </div>
    </div>
  );
}
