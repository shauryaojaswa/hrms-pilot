/**
 * Pure integer proleptic-Gregorian calendar arithmetic (Howard Hinnant civil algorithms).
 * No Date objects, no local timezone, no UTC-vs-IST drift.
 */

export function daysFromCivil(y: number, m: number, d: number): number {
  const yy = m <= 2 ? y - 1 : y;
  const era = Math.floor(yy / 400);
  const yoe = yy - era * 400;
  const mp = m + (m > 2 ? -3 : 9);
  const doy = Math.floor((153 * mp + 2) / 5) + d - 1;
  const doe = yoe * 365 + Math.floor(yoe / 4) - Math.floor(yoe / 100) + doy;
  return era * 146097 + doe - 719468;
}

export function civilFromDays(z0: number): { y: number; m: number; d: number } {
  const z = z0 + 719468;
  const era = Math.floor(z / 146097);
  const doe = z - era * 146097;
  const yoe = Math.floor((doe - Math.floor(doe / 1460) + Math.floor(doe / 36524) - Math.floor(doe / 146096)) / 365);
  const y = yoe + era * 400;
  const doy = doe - (365 * yoe + Math.floor(yoe / 4) - Math.floor(yoe / 100));
  const mp = Math.floor((5 * doy + 2) / 153);
  const d = doy - Math.floor((153 * mp + 2) / 5) + 1;
  const m = mp + (mp < 10 ? 3 : -9);
  return { y: m <= 2 ? y + 1 : y, m, d };
}

export function parseIso(date: string): { y: number; m: number; d: number } {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(date);
  if (!m) throw new Error(`Invalid ISO date "${date}"`);
  const y = Number(m[1]), mo = Number(m[2]), d = Number(m[3]);
  const z = daysFromCivil(y, mo, d);
  const back = civilFromDays(z);
  if (back.y !== y || back.m !== mo || back.d !== d) throw new Error(`Non-existent calendar date "${date}"`);
  return back;
}

export function formatIso(y: number, m: number, d: number): string {
  return `${String(y).padStart(4, '0')}-${String(m).padStart(2, '0')}-${String(d).padStart(2, '0')}`;
}

export function toDayNum(date: string): number {
  const { y, m, d } = parseIso(date);
  return daysFromCivil(y, m, d);
}

export function fromDayNum(z: number): string {
  const { y, m, d } = civilFromDays(z);
  return formatIso(y, m, d);
}

export function addDaysIso(date: string, n: number): string {
  return fromDayNum(toDayNum(date) + n);
}

/** Inclusive day count between start and end; 0 when end < start. */
export function daysBetweenInclusive(start: string, end: string): number {
  const diff = toDayNum(end) - toDayNum(start);
  return diff < 0 ? 0 : diff + 1;
}

/** Clamped month addition: 2024-01-31 + 1 month -> 2024-02-29; 2025-01-31 + 1 month -> 2025-02-28. */
export function addMonthsClampedIso(date: string, months: number): string {
  const { y, m, d } = parseIso(date);
  const total = y * 12 + (m - 1) + months;
  const ny = Math.floor(total / 12);
  const nm = (total % 12) + 1;
  const firstNext = daysFromCivil(nm === 12 ? ny + 1 : ny, nm === 12 ? 1 : nm + 1, 1);
  const dim = firstNext - daysFromCivil(ny, nm, 1);
  return formatIso(ny, nm, Math.min(d, dim));
}

/** Age in completed integer years on a target date. */
export function ageOnDate(dob: string, onDate: string): number {
  parseIso(dob);
  parseIso(onDate);
  if (dob > onDate) throw new Error(`Date of birth ${dob} is after reference date ${onDate}`);
  let age = Number(onDate.slice(0, 4)) - Number(dob.slice(0, 4));
  const anniv = addMonthsClampedIso(dob, age * 12);
  if (anniv > onDate) age -= 1;
  return age;
}

/**
 * Add n working days (n >= 0) after `startDate` (exclusive start),
 * skipping ISO weekdays in weeklyOffIsoWeekdays (1=Mon..7=Sun) and dates in holidaySet.
 */
export function addWorkingDaysIso(startDate: string, n: number, weeklyOffIsoWeekdays: readonly number[], holidayDates: readonly string[] = []): string {
  if (!Number.isInteger(n) || n < 0) throw new Error('n must be non-negative integer');
  const off = new Set(weeklyOffIsoWeekdays);
  const hol = new Set(holidayDates);
  let z = toDayNum(startDate);
  let remaining = n;
  while (remaining > 0) {
    z += 1;
    const dow = ((z + 3) % 7 + 7) % 7 + 1; // dayNum 0 = 1970-01-01 (Thursday, ISO 4) -> (0+3)%7+1 = 4
    const iso = fromDayNum(z);
    if (!off.has(dow) && !hol.has(iso)) remaining -= 1;
  }
  return fromDayNum(z);
}

export function daysInMonthOf(isoDate: string): number {
  const y = Number(isoDate.slice(0, 4)), m = Number(isoDate.slice(5, 7));
  return daysFromCivil(m === 12 ? y + 1 : y, m === 12 ? 1 : m + 1, 1) - daysFromCivil(y, m, 1);
}

export function financialYearOfDate(isoDate: string): string {
  const y = Number(isoDate.slice(0, 4)), m = Number(isoDate.slice(5, 7));
  const start = m >= 4 ? y : y - 1;
  return `${start}-${String((start + 1) % 100).padStart(2, '0')}`;
}

/** For FY string '2026-27' return inclusive tax-year end date '2027-03-31' (age reckoning at any time during tax year = age on 31 Mar). */
export function taxYearEndDate(fy: string): string {
  const start = Number(fy.slice(0, 4));
  return formatIso(start + 1, 3, 31);
}
