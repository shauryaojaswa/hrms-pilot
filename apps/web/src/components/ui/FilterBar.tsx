'use client';

import type { ReactNode } from 'react';
import { useId } from 'react';
import { X } from 'lucide-react';

export interface ActiveFilter {
  label: string;
  onRemove: () => void;
}

export interface FilterBarProps {
  children: ReactNode;
  /** Buttons that belong to the filter row, e.g. Clear or Apply. */
  actions?: ReactNode;
  /** How many filter controls sit side by side on a wide screen. */
  columns?: 2 | 3 | 4;
  /** What is currently filtering the list, as removable chips. */
  activeFilters?: ActiveFilter[];
  /** Clears every filter at once. */
  onClearAll?: () => void;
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
 *
 * The chips are what a filtered list owes its reader: "why am I seeing three
 * rows?" answered without opening the filter row.
 */
export function FilterBar({
  children,
  actions,
  columns = 4,
  activeFilters,
  onClearAll,
  className,
}: FilterBarProps) {
  return (
    <div className={className}>
      <div className={`grid grid-cols-1 items-end gap-x-4 ${COLUMNS[columns]}`}>
        {children}
        {actions && <div className="mb-3 flex flex-wrap items-center gap-2">{actions}</div>}
      </div>
      {activeFilters && activeFilters.length > 0 ? (
        <div className="mb-3 flex flex-wrap items-center gap-2 text-xs">
          <span className="text-[var(--muted)]">Filtered by</span>
          {activeFilters.map((filter) => (
            <span
              key={filter.label}
              className="inline-flex items-center gap-1 rounded-full border border-[var(--border)] bg-[var(--surface)] px-2 py-0.5"
            >
              {filter.label}
              <button
                type="button"
                onClick={filter.onRemove}
                aria-label={`Remove filter ${filter.label}`}
                className="rounded text-[var(--muted)] hover:text-[var(--text)]"
              >
                <X aria-hidden className="h-3 w-3" strokeWidth={2} />
              </button>
            </span>
          ))}
          {onClearAll ? (
            <button
              type="button"
              onClick={onClearAll}
              className="text-[var(--muted)] underline-offset-2 hover:text-[var(--text)] hover:underline"
            >
              Clear all
            </button>
          ) : null}
        </div>
      ) : null}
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
            <X aria-hidden className="h-3 w-3" strokeWidth={2} />
          </button>
        )}
      </div>
    </div>
  );
}
