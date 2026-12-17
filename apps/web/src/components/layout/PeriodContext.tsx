'use client';
import { createContext, useContext } from 'react';

/**
 * The selected payroll period.
 *
 * The shell owns it (the top bar lets you change it) and every screen reads
 * it, so a screen never shows a different month from the one you selected.
 * A payroll manager looking at "November" in the top bar must not be shown
 * April's run list.
 */
export interface PeriodValue {
  /** 'YYYY-MM' */
  period: string;
  setPeriod: (value: string) => void;
  year: number;
  month: number;
  /** 'YYYY-MM-01' */
  periodStart: string;
  /** 'YYYY-MM-<last day>' */
  periodEnd: string;
  /** The Indian financial year for the period, e.g. '2026-27'. */
  financialYear: string;
}

export const PeriodContext = createContext<PeriodValue | null>(null);

export function usePeriod(): PeriodValue {
  const value = useContext(PeriodContext);
  if (!value) {
    throw new Error('usePeriod must be used inside the app shell');
  }
  return value;
}

/** Last day of a month, without touching Date's timezone behaviour. */
export function lastDayOfMonth(year: number, month: number): number {
  return new Date(Date.UTC(year, month, 0)).getUTCDate();
}

/** The financial year (April–March) a calendar month belongs to. */
export function financialYearFor(year: number, month: number): string {
  // April 2026 → 2026-27; January 2027 → 2026-27.
  const startYear = month >= 4 ? year : year - 1;
  return `${startYear}-${String((startYear + 1) % 100).padStart(2, '0')}`;
}

export function periodValue(period: string, setPeriod: (value: string) => void): PeriodValue {
  const [yearPart, monthPart] = period.split('-');
  const year = Number(yearPart);
  const month = Number(monthPart);
  const safeYear = Number.isFinite(year) ? year : new Date().getFullYear();
  const safeMonth = Number.isFinite(month) ? month : new Date().getMonth() + 1;
  return {
    period,
    setPeriod,
    year: safeYear,
    month: safeMonth,
    periodStart: `${safeYear}-${String(safeMonth).padStart(2, '0')}-01`,
    periodEnd: `${safeYear}-${String(safeMonth).padStart(2, '0')}-${String(
      lastDayOfMonth(safeYear, safeMonth),
    ).padStart(2, '0')}`,
    financialYear: financialYearFor(safeYear, safeMonth),
  };
}
