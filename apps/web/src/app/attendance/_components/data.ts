/**
 * Attendance types and pure helpers shared by every attendance screen.
 *
 * DayStatus is a mirror of the payroll engine's vocabulary
 * (packages/payroll-engine/src/types.ts) — the API contract forbids any other
 * value, so it is declared here once and reused by the grid, the import
 * preview and the summary maths.
 */
import { api, type ListResponse } from '@/lib/api';

export const DAY_STATUSES = [
  'PRESENT',
  'HALF_DAY',
  'ABSENT',
  'WEEKLY_OFF',
  'HOLIDAY',
  'PAID_LEAVE',
  'LOP_LEAVE',
  'ON_DUTY',
  'WFH',
  'MATERNITY',
] as const;

export type DayStatus = (typeof DAY_STATUSES)[number];

export function isDayStatus(value: string): value is DayStatus {
  return (DAY_STATUSES as readonly string[]).includes(value);
}

export const STATUS_LABEL: Record<DayStatus, string> = {
  PRESENT: 'Present',
  HALF_DAY: 'Half day',
  ABSENT: 'Absent',
  WEEKLY_OFF: 'Weekly off',
  HOLIDAY: 'Holiday',
  PAID_LEAVE: 'Paid leave',
  LOP_LEAVE: 'LOP leave',
  ON_DUTY: 'On duty',
  WFH: 'Work from home',
  MATERNITY: 'Maternity',
};

/** Short label for a dense calendar cell. */
export const STATUS_SHORT: Record<DayStatus, string> = {
  PRESENT: 'P',
  HALF_DAY: '½',
  ABSENT: 'A',
  WEEKLY_OFF: 'WO',
  HOLIDAY: 'H',
  PAID_LEAVE: 'PL',
  LOP_LEAVE: 'LOP',
  ON_DUTY: 'OD',
  WFH: 'WFH',
  MATERNITY: 'MAT',
};

export interface StatusStyle {
  color: string;
  background: string;
  border: string;
}

/** One palette for both the chip and the calendar cell - every colour is a
 *  token in globals.css, so the day grid, the legend and the summary bar can
 *  never drift apart, and ABSENT carries the red axe accepted (6.05:1) rather
 *  than the one it used to carry at 4.44:1. */
export const STATUS_STYLE: Record<DayStatus, StatusStyle> = {
  PRESENT: { color: 'var(--success-text)', background: 'var(--success-bg)', border: 'var(--success-border)' },
  HALF_DAY: { color: 'var(--warning-text)', background: 'var(--warning-bg)', border: 'var(--warning-border)' },
  ABSENT: { color: 'var(--danger-text)', background: 'var(--danger-bg)', border: 'var(--danger-border)' },
  WEEKLY_OFF: {
    color: 'var(--chip-weekly-off-text)',
    background: 'var(--chip-weekly-off-bg)',
    border: 'var(--chip-weekly-off-border)',
  },
  HOLIDAY: {
    color: 'var(--chip-holiday-text)',
    background: 'var(--chip-holiday-bg)',
    border: 'var(--chip-holiday-border)',
  },
  PAID_LEAVE: { color: 'var(--info-text)', background: 'var(--info-bg)', border: 'var(--info-border)' },
  LOP_LEAVE: { color: 'var(--chip-lop-text)', background: 'var(--chip-lop-bg)', border: 'var(--chip-lop-border)' },
  ON_DUTY: {
    color: 'var(--chip-on-duty-text)',
    background: 'var(--chip-on-duty-bg)',
    border: 'var(--chip-on-duty-border)',
  },
  WFH: { color: 'var(--chip-wfh-text)', background: 'var(--chip-wfh-bg)', border: 'var(--chip-wfh-border)' },
  MATERNITY: {
    color: 'var(--chip-maternity-text)',
    background: 'var(--chip-maternity-bg)',
    border: 'var(--chip-maternity-border)',
  },
};

// ───────────────────────── API shapes ─────────────────────────

export interface Employee {
  id: string;
  employeeCode: string;
  fullName: string;
  status?: string;
  locationId?: string;
  departmentId?: string;
  designationId?: string;
  /** YYYY-MM-DD */
  dateOfJoining?: string;
  dateOfExit?: string | null;
}

export interface AttendanceDay {
  /** YYYY-MM-DD */
  date: string;
  status: DayStatus;
  workedMinutes: number;
  otMinutes: number;
  firstInAt?: string | null;
  lastOutAt?: string | null;
}

/** GET /v1/attendance/sheet */
export interface SheetResponse {
  days?: AttendanceDay[];
  summary?: unknown;
}

/** POST /v1/attendance/import */
export interface ImportError {
  row?: number;
  line?: number;
  message?: string;
  error?: string;
  employeeCode?: string;
  employee_code?: string;
  [key: string]: unknown;
}

export interface ImportResult {
  inserted?: number;
  /** Day rows whose value CHANGED (the import is an upsert). */
  updated?: number;
  duplicates?: number;
  rejected?: number;
  errors?: ImportError[];
}

export interface SheetRow {
  employee: Employee;
  days: AttendanceDay[];
  /** Set when the sheet for this employee could not be fetched. */
  error?: string;
}

// ───────────────────────── API calls ─────────────────────────

const EMPLOYEE_PAGE_SIZE = 200;

/** Page through /v1/employees so the overview is not silently capped at 50. */
export async function fetchAllEmployees(): Promise<Employee[]> {
  const all: Employee[] = [];
  for (let page = 1; page <= 10; page++) {
    const res = await api.get<ListResponse<Employee> | Employee[]>(
      `/v1/employees?page=${page}&pageSize=${EMPLOYEE_PAGE_SIZE}`,
    );
    const items = Array.isArray(res) ? res : (res.items ?? []);
    all.push(...items);
    const total = Array.isArray(res) ? all.length : (res.total ?? all.length);
    if (items.length < EMPLOYEE_PAGE_SIZE || all.length >= total) break;
  }
  return all;
}

export async function fetchEmployee(employeeId: string): Promise<Employee> {
  return api.get<Employee>(`/v1/employees/${encodeURIComponent(employeeId)}`);
}

export async function fetchSheet(
  employeeId: string,
  periodStart: string,
  periodEnd: string,
): Promise<AttendanceDay[]> {
  const query = new URLSearchParams({ employeeId, periodStart, periodEnd });
  const res = await api.get<SheetResponse>(`/v1/attendance/sheet?${query.toString()}`);
  return Array.isArray(res.days) ? res.days.map(normalizeDay) : [];
}

/** Keep the sheet tolerant of a null timestamp / missing minute count. */
function normalizeDay(day: AttendanceDay): AttendanceDay {
  return {
    date: day.date.slice(0, 10),
    status: day.status,
    workedMinutes: Number.isFinite(day.workedMinutes) ? day.workedMinutes : 0,
    otMinutes: Number.isFinite(day.otMinutes) ? day.otMinutes : 0,
    firstInAt: day.firstInAt ?? null,
    lastOutAt: day.lastOutAt ?? null,
  };
}

// ───────────────────────── period helpers ─────────────────────────

export interface Period {
  /** YYYY-MM-DD, inclusive */
  start: string;
  /** YYYY-MM-DD, inclusive */
  end: string;
  days: string[];
}

/** '2026-12' → the inclusive period and every date in it. */
export function periodForMonth(month: string): Period {
  const [year, monthNumber] = month.split('-').map(Number) as [number, number];
  const lastDay = new Date(Date.UTC(year, monthNumber, 0)).getUTCDate();
  const start = `${month}-01`;
  const end = `${month}-${String(lastDay).padStart(2, '0')}`;
  return { start, end, days: datesBetween(start, end) };
}

export function datesBetween(start: string, end: string): string[] {
  const out: string[] = [];
  const cursor = new Date(`${start}T00:00:00Z`);
  const last = new Date(`${end}T00:00:00Z`);
  while (cursor.getTime() <= last.getTime()) {
    out.push(cursor.toISOString().slice(0, 10));
    cursor.setUTCDate(cursor.getUTCDate() + 1);
  }
  return out;
}

/** YYYY-MM for today, in the browser's local calendar. */
export function currentMonth(): string {
  const now = new Date();
  return `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}`;
}

export function monthOf(date: string | undefined): string {
  return date && /^\d{4}-\d{2}/.test(date) ? date.slice(0, 7) : currentMonth();
}

// ───────────────────────── summary maths ─────────────────────────

export interface DaySummary {
  recordedDays: number;
  present: number;
  halfDays: number;
  absent: number;
  lopLeave: number;
  paidLeave: number;
  weeklyOff: number;
  holidays: number;
  onDuty: number;
  wfh: number;
  maternity: number;
  otMinutes: number;
  workedMinutes: number;
  /** absent + LOP leave + ½ per half day */
  lopDays: number;
  /** Recorded days that earn pay: present + ½ half day + leave + offs + holidays… */
  payableDays: number;
}

export function summarizeDays(days: readonly AttendanceDay[]): DaySummary {
  const summary: DaySummary = {
    recordedDays: days.length,
    present: 0,
    halfDays: 0,
    absent: 0,
    lopLeave: 0,
    paidLeave: 0,
    weeklyOff: 0,
    holidays: 0,
    onDuty: 0,
    wfh: 0,
    maternity: 0,
    otMinutes: 0,
    workedMinutes: 0,
    lopDays: 0,
    payableDays: 0,
  };

  for (const day of days) {
    summary.otMinutes += day.otMinutes;
    summary.workedMinutes += day.workedMinutes;
    switch (day.status) {
      case 'PRESENT':
        summary.present += 1;
        break;
      case 'HALF_DAY':
        summary.halfDays += 1;
        break;
      case 'ABSENT':
        summary.absent += 1;
        break;
      case 'LOP_LEAVE':
        summary.lopLeave += 1;
        break;
      case 'PAID_LEAVE':
        summary.paidLeave += 1;
        break;
      case 'WEEKLY_OFF':
        summary.weeklyOff += 1;
        break;
      case 'HOLIDAY':
        summary.holidays += 1;
        break;
      case 'ON_DUTY':
        summary.onDuty += 1;
        break;
      case 'WFH':
        summary.wfh += 1;
        break;
      case 'MATERNITY':
        summary.maternity += 1;
        break;
    }
  }

  summary.lopDays = summary.absent + summary.lopLeave + summary.halfDays * 0.5;
  summary.payableDays =
    summary.present +
    summary.halfDays * 0.5 +
    summary.paidLeave +
    summary.weeklyOff +
    summary.holidays +
    summary.onDuty +
    summary.wfh +
    summary.maternity;
  return summary;
}

export function minutesToHours(minutes: number): string {
  const safe = Math.max(0, Math.round(minutes));
  const hours = Math.floor(safe / 60);
  const rest = safe % 60;
  return rest === 0 ? `${hours}h` : `${hours}h ${rest}m`;
}

/** '2.5' style day counts without trailing zeros. */
export function formatDays(value: number): string {
  return Number.isInteger(value) ? String(value) : value.toFixed(1);
}

/** HH:mm out of an ISO timestamp (local clock) or a naive punch string. */
export function timeOf(value: string | null | undefined): string {
  if (!value) return '';
  // A full timestamp (Z or an offset) is a real instant: show it on the local clock.
  if (/[zZ]|[+-]\d{2}:?\d{2}$/.test(value)) {
    const date = new Date(value);
    if (!Number.isNaN(date.getTime())) {
      return `${String(date.getHours()).padStart(2, '0')}:${String(date.getMinutes()).padStart(2, '0')}`;
    }
  }
  const match = /T(\d{2}:\d{2})/.exec(value);
  if (match) return match[1]!;
  return /^\d{2}:\d{2}$/.test(value) ? value : '';
}

/** Turn a date + HH:mm from the editor into the RFC 3339 timestamp the API stores. */
export function timestampOf(date: string, time: string): string | null {
  if (!time) return null;
  const local = new Date(`${date}T${time}:00`);
  return Number.isNaN(local.getTime()) ? null : local.toISOString();
}

/** Run async work with a small concurrency cap (the overview fetches one sheet per employee). */
export async function mapLimit<T, R>(
  items: readonly T[],
  limit: number,
  fn: (item: T) => Promise<R>,
): Promise<PromiseSettledResult<R>[]> {
  const results: PromiseSettledResult<R>[] = new Array(items.length);
  let next = 0;
  async function worker(): Promise<void> {
    while (next < items.length) {
      const index = next++;
      try {
        results[index] = { status: 'fulfilled', value: await fn(items[index]!) };
      } catch (reason) {
        results[index] = { status: 'rejected', reason };
      }
    }
  }
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, () => worker()));
  return results;
}

export function errorMessage(error: unknown): string {
  if (error instanceof Error) return error.message;
  return 'Request failed';
}
