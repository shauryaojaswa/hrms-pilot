/**
 * Leave upload: parsing, employee matching, per-date planning and LWP math.
 *
 * This module is PURE - it never talks to a database. The service reads the
 * tenant's employees, leave types, ledger balances, existing attendance days,
 * prior upload debits and locked payroll periods, hands them in here, and
 * writes exactly what the plan says.
 *
 * WHY THE PLAN IS SPLIT FROM THE WRITES
 *
 * A leave upload is a money operation: a matched row debits an append-only
 * ledger and writes attendance days that payroll reads. The interesting
 * question - "who matched, which day clashes, how much is paid from balance
 * and how much becomes LWP?" - is answered here, deterministically, so the
 * same answer can be previewed, tested without a database, and then applied.
 *
 * DAYS ARE HUNDREDTHS
 *
 * Every day count is an integer number of hundredths (1 day = 100) so that
 * 0.1 + 0.2 style float drift can never turn a balance of 1.5 into 1.4999999
 * or an LWP of 1 into 0.9999999. The database stores numeric(5,2); the
 * conversion is `(hundredths / 100).toFixed(2)` on the way out.
 *
 * THE LOP-PARITY TRAP (why paid allocation is floored to a half day)
 *
 * `attendance_days` carries ONE whole/half-day status per date, and the
 * payroll engine turns those statuses into LOP:
 *
 *   PAID_LEAVE -> 0 LOP, HALF_DAY -> 0.5 LOP, LOP_LEAVE/ABSENT -> 1 LOP
 *   (packages/payroll-engine/src/period.ts `lopWeight`, used by
 *   computePeriodMath through the day rows the assembler passes).
 *
 * A ledger balance can hold any 2-decimal value (a monthly accrual of 15/12
 * is 1.25), but attendance can only express LOP in half days. Allocating the
 * exact 1.25 would produce an LWP part of 0.25 that no status represents -
 * the payroll LOP would then differ from the LWP the preview promised. So the
 * paid part is FLOORED to a half day: the residual (up to 0.49) stays on the
 * ledger for the next request, and the LWP part is always exactly 0, 0.5 or 1
 * per date - which `lopWeightFor` maps to a real status with EXACT parity.
 * The trade is stated, not hidden: `paidFromBalanceDays` and `lwpDays` are
 * what payroll will actually see.
 */
import { parseSpreadsheetDate } from '@hrms/importers';

/** Hundredths of a day in one day. */
export const HUNDREDTHS_PER_DAY = 100;

/** The largest name we run the fuzzy matcher on (bounded work, see below). */
const MAX_MATCH_NAME_LENGTH = 120;

/** The longest leave span one row may cover, in calendar days. */
export const MAX_SPAN_DAYS = 62;

// ───────────────────────────── headers ─────────────────────────────

/** The fields a leave upload row can carry. */
export type UploadField =
  | 'employeeCode'
  | 'employeeName'
  | 'dateOfJoining'
  | 'from'
  | 'to'
  | 'days'
  | 'halfDay'
  | 'reason'
  | 'leaveType'
  | 'leaveTypeId';

/**
 * The header spellings each field answers to, most specific first.
 *
 * A header is compared after `normaliseHeader`: lowercased, with everything
 * that is not a letter or a digit removed. So `Emp Code`, `emp_code` and
 * `EmployeeCode` are one header.
 */
export const HEADER_ALIASES: Record<UploadField, readonly string[]> = {
  employeeCode: ['empcode', 'employeecode', 'updateempcode', 'code'],
  employeeName: ['employeename', 'empname', 'name'],
  dateOfJoining: ['joiningdate', 'dateofjoining', 'doj'],
  from: ['fromdate', 'startdate', 'from'],
  to: ['todate', 'enddate', 'to'],
  days: ['leavedays', 'days'],
  halfDay: ['halfday', 'hd'],
  reason: ['remarks', 'remark', 'reason', 'note'],
  leaveType: ['leavetype', 'type'],
  leaveTypeId: ['leavetypeid'],
};

const UPLOAD_FIELDS = Object.keys(HEADER_ALIASES) as UploadField[];

/** A header as the importer compares it: lowercase letters and digits only. */
export function normaliseHeader(header: string): string {
  return String(header).toLowerCase().replace(/[^a-z0-9]/g, '');
}

/**
 * Map one raw record (a JSON row object or a sheet record) to our fields.
 *
 * The alias lists are ordered, so a sheet that carries both `Emp Code` and a
 * bare `Code` reads `Emp Code` as the employee code - the specific spelling
 * wins over the generic one, whatever the column order.
 */
export function mapRecordToFields(
  record: Record<string, unknown>,
): Partial<Record<UploadField, unknown>> {
  const headers = Object.keys(record).map((header) => ({
    header,
    key: normaliseHeader(header),
  }));
  const out: Partial<Record<UploadField, unknown>> = {};
  for (const field of UPLOAD_FIELDS) {
    for (const alias of HEADER_ALIASES[field]) {
      const hit = headers.find((entry) => entry.key === alias);
      if (hit) {
        out[field] = record[hit.header];
        break;
      }
    }
  }
  return out;
}

// ───────────────────────────── issues ─────────────────────────────

/**
 * One problem with the upload.
 *
 * The message NEVER repeats a cell's value: an employee name, an employee
 * code and a reason are personal data, and an error message travels into logs,
 * tickets and emails. Row numbers, leave type codes, status codes and day
 * counts are safe and are what a person needs to find the row.
 */
export interface UploadIssue {
  /** The 1-based row among the uploaded data rows, or null for the file. */
  row: number | null;
  /** A fixed machine code, e.g. DATE_AMBIGUOUS. */
  code: string;
  message: string;
}

function rowIssue(row: number, code: string, message: string): UploadIssue {
  return { row, code, message: `row ${row}: ${message}` };
}

// ───────────────────────────── hundredths ─────────────────────────────

/** Days -> hundredths, rounded to the nearest hundredth. */
export function toHundredths(days: number): number {
  return Math.round(days * HUNDREDTHS_PER_DAY);
}

/** Hundredths -> days. */
export function hundredthsToDays(hundredths: number): number {
  return hundredths / HUNDREDTHS_PER_DAY;
}

/** Hundredths -> the exact 2-decimal string a numeric(5,2) column takes. */
export function hundredthsToDecimalString(hundredths: number): string {
  return (hundredths / HUNDREDTHS_PER_DAY).toFixed(2);
}

/**
 * A day count from a cell, in hundredths, or null when it is not a number.
 *
 * Numeric strings are read exactly ('2.5' is 250, never 2.4999...): the whole
 * part and the two decimal digits are parsed separately.
 */
export function parseDaysToHundredths(value: unknown): number | null {
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) return null;
    return Math.round(value * HUNDREDTHS_PER_DAY);
  }
  if (typeof value !== 'string') return null;
  const text = value.trim().replace(/,/g, '');
  if (text === '') return null;
  if (!/^-?\d+(?:\.\d{1,2})?$/.test(text)) return null;
  const negative = text.startsWith('-');
  const unsigned = negative ? text.slice(1) : text;
  const [wholeRaw, fractionRaw = ''] = unsigned.split('.');
  const whole = Number(wholeRaw);
  const fraction = Number((fractionRaw + '00').slice(0, 2));
  const total = whole * HUNDREDTHS_PER_DAY + fraction;
  return negative ? -total : total;
}

/** Floor a hundredths amount to a whole half day (the LOP-parity rule above). */
export function quantiseToHalfDayDown(hundredths: number): number {
  const halfDay = HUNDREDTHS_PER_DAY / 2;
  return Math.floor(hundredths / halfDay) * halfDay;
}

// ───────────────────────────── dates ─────────────────────────────

function utcMs(date: string): number {
  return Date.UTC(Number(date.slice(0, 4)), Number(date.slice(5, 7)) - 1, Number(date.slice(8, 10)));
}

/** Every calendar date in [from, to], inclusive, ascending. */
export function calendarDates(from: string, to: string): string[] {
  const out: string[] = [];
  for (let ms = utcMs(from); ms <= utcMs(to); ms += 86_400_000) {
    out.push(new Date(ms).toISOString().slice(0, 10));
  }
  return out;
}

/** Inclusive count of calendar days in [from, to] (0 when from > to). */
export function inclusiveDayCount(from: string, to: string): number {
  if (from > to) return 0;
  return Math.round((utcMs(to) - utcMs(from)) / 86_400_000) + 1;
}

function isSaneLeaveDate(date: string): boolean {
  const year = Number(date.slice(0, 4));
  return year >= 2000 && year <= 2100;
}

// ───────────────────────────── weighted dates ─────────────────────────────

/** One date of a leave row and the day weight it carries (50 or 100). */
export interface WeightedDate {
  date: string;
  weightHundredths: number;
}

/**
 * Spread `daysHundredths` over the dates IN ORDER, at most one day per date.
 *
 * A half day is a single date of 0.5. Otherwise each date takes up to a full
 * day until the days are exhausted; trailing dates take nothing and are
 * reported with weight 0 (the caller never writes them). `days` greater than
 * the number of dates is refused by the caller with DAYS_EXCEED_DATES - this
 * function never inflates a day beyond 1.
 */
export function distributeWeights(
  dates: readonly string[],
  daysHundredths: number,
  halfDay: boolean,
): WeightedDate[] {
  const cap = halfDay ? HUNDREDTHS_PER_DAY / 2 : HUNDREDTHS_PER_DAY;
  let remaining = daysHundredths;
  return dates.map((date) => {
    const weight = remaining > 0 ? Math.min(cap, remaining) : 0;
    remaining -= weight;
    return { date, weightHundredths: weight };
  });
}

// ───────────────────────────── employee matching ─────────────────────────────

/** An employee as the matcher sees one - never more than it needs. */
export interface UploadEmployee {
  id: string;
  employeeCode: string;
  fullName: string;
  /** 'YYYY-MM-DD', or null for a DRAFT with no joining date. */
  dateOfJoining: string | null;
}

export type MatchMethod = 'CODE' | 'NAME_AND_DOJ' | 'FUZZY' | 'NAME_DOJ_SUGGESTION';

export interface EmployeeMatch {
  outcome: 'READY' | 'NEEDS_DECISION' | 'ERROR';
  /** How the row was matched when it is READY. */
  method: MatchMethod | null;
  employeeId: string | null;
  /** A candidate a human would confirm - never applied automatically. */
  suggestedEmployeeId: string | null;
  suggestedMethod: 'FUZZY' | 'NAME_DOJ_SUGGESTION' | null;
  /** A fixed reason code when the row needs a decision. */
  reason: string | null;
  /** How many candidates the decision is between - a count, never names. */
  candidates: number;
}

/**
 * The comparable form of a name: lowercase alphanumeric tokens.
 *
 * 'Ravi  Kumar-Singh' and 'ravi kumar singh' are the same person typed two
 * ways; punctuation and spacing are not part of a name.
 */
export function normaliseEmployeeName(name: string): string {
  return String(name ?? '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, ' ')
    .trim()
    .replace(/\s+/g, ' ')
    .slice(0, MAX_MATCH_NAME_LENGTH);
}

/**
 * Levenshtein edit distance, bounded.
 *
 * The strings are sliced to MAX_MATCH_NAME_LENGTH and the DP bails out as
 * soon as a row's cheapest cost exceeds `maxDistance` - a name that is far
 * from every token costs a band, not a matrix. Deterministic: same inputs,
 * same distance, no locale and no randomness.
 */
export function levenshtein(a: string, b: string, maxDistance = Number.POSITIVE_INFINITY): number {
  const left = a.slice(0, MAX_MATCH_NAME_LENGTH);
  const right = b.slice(0, MAX_MATCH_NAME_LENGTH);
  if (left === right) return 0;
  if (Math.abs(left.length - right.length) > maxDistance) return maxDistance + 1;
  if (left.length === 0) return right.length;
  if (right.length === 0) return left.length;

  let previous = Array.from({ length: right.length + 1 }, (_, index) => index);
  for (let i = 1; i <= left.length; i += 1) {
    const current: number[] = [i];
    let rowMin = i;
    for (let j = 1; j <= right.length; j += 1) {
      const cost = left[i - 1] === right[j - 1] ? 0 : 1;
      const value = Math.min(
        previous[j]! + 1,
        current[j - 1]! + 1,
        previous[j - 1]! + cost,
      );
      current.push(value);
      if (value < rowMin) rowMin = value;
    }
    if (rowMin > maxDistance) return maxDistance + 1;
    previous = current;
  }
  return previous[right.length]!;
}

/**
 * How far a name may be misspelled and still be offered as a suggestion.
 *
 * Short names tolerate one edit, long ones three: enough for a dropped letter
 * or a swapped pair, never enough to turn one person into another. The
 * threshold only decides whether a SUGGESTION is made - a fuzzy row is never
 * applied without a human confirmation.
 */
export function fuzzyThreshold(normalisedLength: number): number {
  return Math.max(1, Math.min(3, Math.floor(normalisedLength / 4)));
}

/**
 * Match one upload row to an employee, in the documented order:
 *
 *   1. an exact employee code (the code always wins);
 *   2. an exact name AND date of joining - only when exactly one employee has
 *      both, because picking the first of several is a guess;
 *   3. a deterministic fuzzy name match - a suggestion for a human, never an
 *      automatic pick; a tie suggests nobody.
 *
 * A code that matches nobody is NEVER silently retried as a name: the row
 * says CODE_NOT_FOUND, and an exact name+DOJ match may be attached as a
 * suggestion that still needs confirmation.
 */
export function matchUploadEmployee(
  row: { employeeCode?: string | null; employeeName?: string | null; dateOfJoining?: string | null },
  employees: readonly UploadEmployee[],
): EmployeeMatch {
  const code = String(row.employeeCode ?? '').trim().toLowerCase();
  const name = normaliseEmployeeName(row.employeeName ?? '');
  const doj = row.dateOfJoining ? String(row.dateOfJoining) : null;

  if (code !== '') {
    const byCode = employees.filter((employee) => employee.employeeCode.trim().toLowerCase() === code);
    if (byCode.length === 1) {
      return ready('CODE', byCode[0]!.id);
    }
    if (byCode.length > 1) {
      return {
        outcome: 'NEEDS_DECISION',
        method: null,
        employeeId: null,
        suggestedEmployeeId: null,
        suggestedMethod: null,
        reason: 'AMBIGUOUS_CODE',
        candidates: byCode.length,
      };
    }
    // The code is authoritative and it matched nobody. A name+DOJ match may
    // be offered as a suggestion - the row still needs a human.
    let suggestion: UploadEmployee | null = null;
    if (name !== '' && doj) {
      const byNameDoj = employees.filter(
        (employee) => employee.dateOfJoining === doj && normaliseEmployeeName(employee.fullName) === name,
      );
      if (byNameDoj.length === 1) suggestion = byNameDoj[0]!;
    }
    return {
      outcome: 'NEEDS_DECISION',
      method: null,
      employeeId: null,
      suggestedEmployeeId: suggestion?.id ?? null,
      suggestedMethod: suggestion ? 'NAME_DOJ_SUGGESTION' : null,
      reason: 'CODE_NOT_FOUND',
      candidates: suggestion ? 1 : 0,
    };
  }

  if (name !== '' && doj) {
    const byNameDoj = employees.filter(
      (employee) => employee.dateOfJoining === doj && normaliseEmployeeName(employee.fullName) === name,
    );
    if (byNameDoj.length === 1) return ready('NAME_AND_DOJ', byNameDoj[0]!.id);
    if (byNameDoj.length > 1) {
      return {
        outcome: 'NEEDS_DECISION',
        method: null,
        employeeId: null,
        suggestedEmployeeId: null,
        suggestedMethod: null,
        reason: 'AMBIGUOUS_NAME_DOJ',
        candidates: byNameDoj.length,
      };
    }
  }

  if (name !== '') {
    const threshold = fuzzyThreshold(name.length);
    const scored = employees.map((employee) => ({
      employee,
      distance: levenshtein(name, normaliseEmployeeName(employee.fullName), threshold),
    }));
    const best = scored.reduce((min, entry) => Math.min(min, entry.distance), Number.POSITIVE_INFINITY);
    if (best <= threshold) {
      const bestOnes = scored.filter((entry) => entry.distance === best);
      if (bestOnes.length === 1) {
        return {
          outcome: 'NEEDS_DECISION',
          method: null,
          employeeId: null,
          suggestedEmployeeId: bestOnes[0]!.employee.id,
          suggestedMethod: 'FUZZY',
          reason: 'FUZZY_CONFIRM_REQUIRED',
          candidates: 1,
        };
      }
      return {
        outcome: 'NEEDS_DECISION',
        method: null,
        employeeId: null,
        suggestedEmployeeId: null,
        suggestedMethod: null,
        reason: 'AMBIGUOUS_FUZZY',
        candidates: bestOnes.length,
      };
    }
    return {
      outcome: 'NEEDS_DECISION',
      method: null,
      employeeId: null,
      suggestedEmployeeId: null,
      suggestedMethod: null,
      reason: 'EMPLOYEE_NOT_FOUND',
      candidates: 0,
    };
  }

  return {
    outcome: 'ERROR',
    method: null,
    employeeId: null,
    suggestedEmployeeId: null,
    suggestedMethod: null,
    reason: 'EMPLOYEE_IDENTITY_REQUIRED',
    candidates: 0,
  };
}

function ready(method: MatchMethod, employeeId: string): EmployeeMatch {
  return {
    outcome: 'READY',
    method,
    employeeId,
    suggestedEmployeeId: null,
    suggestedMethod: null,
    reason: null,
    candidates: 1,
  };
}

// ───────────────────────────── row parsing ─────────────────────────────

/** A leave row read from the file, validated field by field. */
export interface ParsedLeaveRow {
  /** 1-based row among the uploaded data rows (the same number for JSON and xlsx). */
  rowNumber: number;
  /** The stable key a confirmation names. Equal to the row number as a string. */
  rowKey: string;
  employeeCode: string;
  employeeName: string;
  dateOfJoining: string | null;
  from: string | null;
  to: string | null;
  /** The `days` cell, in hundredths, or null when it was omitted. */
  daysGiven: number | null;
  halfDay: boolean;
  reason: string;
  leaveTypeCode: string | null;
  leaveTypeId: string | null;
  dates: WeightedDate[];
  /** Total days this row asks for, in hundredths (0 when the dates are unreadable). */
  daysRequested: number;
  issues: UploadIssue[];
}

const HALF_DAY_TRUE = new Set(['y', 'yes', 'true', '1', '0.5', 'half', 'h']);
const HALF_DAY_FALSE = new Set(['', 'n', 'no', 'false', '0']);

function cellText(value: unknown): string {
  if (value === null || value === undefined) return '';
  if (value instanceof Date) return value.toISOString().slice(0, 10);
  return String(value).trim();
}

function readDateCell(
  value: unknown,
  rowNumber: number,
  label: string,
  issues: UploadIssue[],
): string | null {
  if (value === null || value === undefined || cellText(value) === '') return null;
  const parsed = parseSpreadsheetDate(value);
  if (parsed.status === 'OK') return parsed.value;
  if (parsed.status === 'AMBIGUOUS') {
    // The file does not say whether 03/04 is March 4th or April 3rd. Guessing
    // is how a leave lands on the wrong day and payroll pays the wrong one.
    issues.push(
      rowIssue(rowNumber, 'DATE_AMBIGUOUS', `${label} date is ambiguous (day and month could be swapped): write it as YYYY-MM-DD`),
    );
    return null;
  }
  if (parsed.status === 'EMPTY') return null;
  issues.push(rowIssue(rowNumber, 'DATE_INVALID', `${label} date could not be read: write it as YYYY-MM-DD`));
  return null;
}

/**
 * Read every raw record into a validated row.
 *
 * Nothing here knows about the tenant: leave types and employees are resolved
 * by `planLeaveUpload`, because that is where the tenant's data lives. A row
 * with a blocking issue still carries its identity fields - the preview can
 * then say WHO the row was about without ever putting that in a message.
 */
export function parseLeaveUploadRows(records: readonly Record<string, unknown>[]): ParsedLeaveRow[] {
  return records.map((record, index) => parseLeaveUploadRow(record, index + 1));
}

function parseLeaveUploadRow(record: Record<string, unknown>, rowNumber: number): ParsedLeaveRow {
  const issues: UploadIssue[] = [];
  const fields = mapRecordToFields(record);

  const employeeCode = cellText(fields.employeeCode);
  const employeeName = cellText(fields.employeeName);
  const dateOfJoining = readDateCell(fields.dateOfJoining, rowNumber, 'Joining', issues);

  const from = readDateCell(fields.from, rowNumber, 'From', issues);
  let to = readDateCell(fields.to, rowNumber, 'To', issues);
  if (from !== null && to === null && cellText(fields.to) === '') to = from; // blank To = same day

  if (from === null) {
    issues.push(rowIssue(rowNumber, 'MISSING_FROM', 'the From date is required'));
  } else if (!isSaneLeaveDate(from)) {
    issues.push(rowIssue(rowNumber, 'DATE_OUT_OF_RANGE', 'the From date is outside 2000-2100'));
  }
  if (to !== null && !isSaneLeaveDate(to)) {
    issues.push(rowIssue(rowNumber, 'DATE_OUT_OF_RANGE', 'the To date is outside 2000-2100'));
  }

  let dates: string[] = [];
  if (from !== null && to !== null && isSaneLeaveDate(from) && isSaneLeaveDate(to)) {
    if (from > to) {
      issues.push(rowIssue(rowNumber, 'INVALID_DATE_RANGE', 'From is after To'));
    } else if (inclusiveDayCount(from, to) > MAX_SPAN_DAYS) {
      issues.push(
        rowIssue(rowNumber, 'SPAN_TOO_LONG', `the span is longer than ${MAX_SPAN_DAYS} calendar days - split the row`),
      );
    } else {
      dates = calendarDates(from, to);
    }
  }

  // The half-day flag: a fixed vocabulary, never a guess about "maybe".
  const halfDayRaw = cellText(fields.halfDay).toLowerCase();
  let halfDay = false;
  if (HALF_DAY_TRUE.has(halfDayRaw)) halfDay = true;
  else if (!HALF_DAY_FALSE.has(halfDayRaw)) {
    issues.push(
      rowIssue(rowNumber, 'INVALID_HALF_DAY', 'the Half Day cell is not one of Y/YES/TRUE/1/0.5/HALF or N/NO/FALSE/0'),
    );
  }

  const daysGiven = (() => {
    const text = cellText(fields.days);
    if (text === '') return null;
    const parsed = parseDaysToHundredths(fields.days);
    if (parsed === null) {
      issues.push(rowIssue(rowNumber, 'INVALID_DAYS', 'the Days cell is not a number'));
      return null;
    }
    return parsed;
  })();

  // Half day: only a single date can carry it, and it is exactly 0.5 day.
  let daysHundredths: number | null = null;
  if (halfDay) {
    if (dates.length > 1) {
      issues.push(
        rowIssue(rowNumber, 'HALF_DAY_NOT_SINGLE_DATE', 'a half day needs a single date: split the row or drop Half Day'),
      );
    } else if (daysGiven !== null && daysGiven !== HUNDREDTHS_PER_DAY / 2) {
      issues.push(
        rowIssue(rowNumber, 'HALF_DAY_DAYS_CONFLICT', 'Half Day says 0.5 day but the Days cell says another number'),
      );
    } else if (dates.length === 1) {
      daysHundredths = HUNDREDTHS_PER_DAY / 2;
    }
  } else if (daysGiven !== null) {
    daysHundredths = daysGiven;
  } else if (dates.length > 0) {
    // Documented default: no Days cell means every calendar date of the span,
    // one full day each.
    daysHundredths = dates.length * HUNDREDTHS_PER_DAY;
  }

  const maxWeight = halfDay ? HUNDREDTHS_PER_DAY / 2 : HUNDREDTHS_PER_DAY;
  if (daysHundredths !== null) {
    if (daysHundredths <= 0) {
      issues.push(rowIssue(rowNumber, 'INVALID_DAYS', 'Days must be a positive number'));
    } else if (!Number.isInteger(daysHundredths / (HUNDREDTHS_PER_DAY / 2))) {
      issues.push(rowIssue(rowNumber, 'INVALID_DAYS', 'Days must be a multiple of 0.5'));
    } else if (dates.length > 0 && daysHundredths > dates.length * maxWeight) {
      issues.push(
        rowIssue(rowNumber, 'DAYS_EXCEED_DATES', `${hundredthsToDays(daysHundredths)} days do not fit in ${dates.length} date(s)`),
      );
    }
  }

  const distributable =
    dates.length > 0 &&
    daysHundredths !== null &&
    daysHundredths > 0 &&
    daysHundredths <= dates.length * maxWeight &&
    !issues.some((issue) => issue.code === 'INVALID_DAYS' || issue.code === 'DAYS_EXCEED_DATES');
  const weighted = distributable ? distributeWeights(dates, daysHundredths!, halfDay) : [];

  const reason = cellText(fields.reason).slice(0, 200);
  const leaveTypeCode = cellText(fields.leaveType) || null;
  const leaveTypeId = cellText(fields.leaveTypeId) || null;

  return {
    rowNumber,
    rowKey: String(rowNumber),
    employeeCode,
    employeeName,
    dateOfJoining,
    from,
    to,
    daysGiven,
    halfDay,
    reason,
    leaveTypeCode,
    leaveTypeId,
    dates: weighted,
    daysRequested: weighted.reduce((total, date) => total + date.weightHundredths, 0),
    issues,
  };
}

// ───────────────────────────── attendance statuses ─────────────────────────────

/** The three statuses an upload writes - each with a defined LOP weight. */
export type UploadAttendanceStatus = 'PAID_LEAVE' | 'LOP_LEAVE' | 'HALF_DAY';

/**
 * The LOP weight of an attendance status, exactly as the payroll engine counts
 * it (packages/payroll-engine/src/period.ts `lopWeight`):
 *
 *   HALF_DAY  -> 0.5
 *   ABSENT, LOP_LEAVE -> 1
 *   everything else (PAID_LEAVE, PRESENT, WEEKLY_OFF, ...) -> 0
 *
 * It is duplicated here on purpose: the plan has to assert that the status it
 * chooses costs exactly the LWP it reports, and the engine's day weight is
 * the authority on that. The unit test compares this table with the engine's
 * own `lopWeight` for every status, so the two can never drift apart silently.
 */
export function lopWeightFor(status: string): number {
  switch (status) {
    case 'HALF_DAY':
      return 0.5;
    case 'ABSENT':
    case 'LOP_LEAVE':
      return 1;
    default:
      return 0;
  }
}

/**
 * The attendance status that costs exactly `weight - paid` LOP.
 *
 * With the half-day flooring above, `weight - paid` is always 0, 0.5 or 1:
 *   - nothing unpaid        -> PAID_LEAVE (0 LOP)
 *   - half unpaid (or a     -> HALF_DAY   (0.5 LOP)
 *     fully unpaid half day)
 *   - a full day unpaid     -> LOP_LEAVE  (1 LOP)
 *
 * A paid HALF day is PAID_LEAVE - one attendance row for a 0.5 ledger day -
 * because the engine counts statuses, not ledger quantities. The preview
 * reports `paidLeaveLedgerDays` and `attendancePaidLeaveRows` separately so
 * that one-row/0.5-day difference is visible, never averaged away.
 */
export function attendanceStatusFor(
  weightHundredths: number,
  paidHundredths: number,
): UploadAttendanceStatus {
  const lwp = weightHundredths - paidHundredths;
  if (lwp <= 0) return 'PAID_LEAVE';
  if (paidHundredths <= 0) return weightHundredths === HUNDREDTHS_PER_DAY ? 'LOP_LEAVE' : 'HALF_DAY';
  return 'HALF_DAY';
}

// ───────────────────────────── planning ─────────────────────────────

/** An attendance day that already exists for an employee and a date. */
export interface ExistingAttendanceDay {
  status: string;
  locked: boolean;
}

/** What a date of a row will do. */
export type UploadDateAction =
  | 'WRITE'
  | 'CLASH'
  | 'ALREADY_APPLIED'
  | 'DUPLICATE_IN_FILE'
  | 'NO_ALLOCATION'
  | 'PENDING_CONFIRMATION'
  | 'ROW_ERROR'
  | 'PERIOD_LOCKED';

export interface PlannedDate {
  date: string;
  weightHundredths: number;
  paidHundredths: number;
  lwpHundredths: number;
  action: UploadDateAction;
  /** The status written on commit, when the action is WRITE. */
  attendanceStatus: UploadAttendanceStatus | null;
  /** The status already on the sheet (or LOCKED), when the action is CLASH. */
  existingStatus: string | null;
}

export interface PayableDaysEffect {
  /** LOP days the attendance rows will cost, from `lopWeightFor` of each status. */
  lopDaysAdded: number;
  /** Paid leave days taken from the ledger (0 LOP each). */
  paidLeaveDaysAdded: number;
  /**
   * The change in payable days under the FIXED_DIVISOR model:
   * payableDays = daysInPeriod - effectiveLopDays, so one LOP day costs
   * exactly one payable day whatever the divisor is.
   */
  netChangeInPayableDaysUnderFixedDivisor30: number;
}

export interface PlannedRow {
  rowNumber: number;
  rowKey: string;
  outcome: 'READY' | 'NEEDS_DECISION' | 'ERROR';
  /** True when a commit will post this row (READY, or confirmed by a human). */
  readyToPost: boolean;
  confirmedByHuman: boolean;
  matchMethod: MatchMethod | null;
  matchReason: string | null;
  employeeId: string | null;
  suggestedEmployeeId: string | null;
  suggestedMethod: 'FUZZY' | 'NAME_DOJ_SUGGESTION' | null;
  leaveTypeId: string | null;
  leaveTypeCode: string | null;
  from: string | null;
  to: string | null;
  halfDay: boolean;
  /** The row's reason, trimmed to 200 characters - kept in the ledger note. */
  reason: string;
  daysRequested: number;
  paidFromBalanceDays: number;
  lwpDays: number;
  clashDays: number;
  alreadyAppliedDays: number;
  duplicateDays: number;
  halfDays: number;
  /** Sum of the paid parts - what the ledger will debit. */
  paidLeaveLedgerDays: number;
  /** How many PAID_LEAVE attendance rows that is (a half day is 1 row / 0.5 day). */
  attendancePaidLeaveRows: number;
  balanceBefore: number | null;
  balanceAfter: number | null;
  dates: PlannedDate[];
  payableDaysEffect: PayableDaysEffect;
  issues: UploadIssue[];
}

export interface EmployeeBalanceRollup {
  employeeId: string;
  leaveTypeId: string;
  leaveTypeCode: string;
  balanceBefore: number;
  balanceAfter: number;
  daysRequested: number;
  paidFromBalanceDays: number;
  lwpDays: number;
  clashDays: number;
  alreadyAppliedDays: number;
  halfDays: number;
  lopDaysAdded: number;
  rows: number;
}

export interface LeaveUploadPlan {
  rows: PlannedRow[];
  employeeRollup: EmployeeBalanceRollup[];
  totals: {
    rows: number;
    ready: number;
    needsDecision: number;
    errors: number;
    readyToPost: number;
    daysRequested: number;
    paidFromBalanceDays: number;
    lwpDays: number;
    clashDays: number;
    alreadyAppliedDays: number;
    halfDays: number;
    lopDaysAdded: number;
  };
  issues: UploadIssue[];
}

export interface PlanLeaveUploadInput {
  rows: readonly ParsedLeaveRow[];
  employees: readonly UploadEmployee[];
  leaveTypes: readonly UploadLeaveType[];
  /** `?type=` / `?leaveTypeId=` - the type when a row does not name one. */
  defaultLeaveType?: { code?: string | null; id?: string | null } | null;
  /** `employeeId|leaveTypeId` -> ledger balance in DAYS before this upload. */
  balances: ReadonlyMap<string, number>;
  /** `employeeId|date` -> the attendance row already there. */
  existingAttendance: ReadonlyMap<string, ExistingAttendanceDay>;
  /** `employeeId|leaveTypeId|date` -> a LEAVE_UPLOAD debit already posted. */
  appliedUploadDebits: ReadonlySet<string>;
  /** Payroll periods that are LOCKED, as date ranges. */
  lockedPeriods?: readonly { from: string; to: string }[];
  /** rowNumber -> employeeId, a human's explicit decision. */
  confirmations?: ReadonlyMap<number, string>;
}

export interface UploadLeaveType {
  id: string;
  code: string;
  name: string;
}

/** The key of a ledger balance: one employee, one leave type. */
export function ledgerKey(employeeId: string, leaveTypeId: string): string {
  return `${employeeId}|${leaveTypeId}`;
}

/** The key of an attendance day: one employee, one date. */
export function attendanceKey(employeeId: string, date: string): string {
  return `${employeeId}|${date}`;
}

/** The key of a posted upload debit: one employee, one type, one date. */
export function uploadDebitKey(employeeId: string, leaveTypeId: string, date: string): string {
  return `${employeeId}|${leaveTypeId}|${date}`;
}

function dateInLockedPeriod(date: string, periods: readonly { from: string; to: string }[]): boolean {
  return periods.some((period) => date >= period.from && date <= period.to);
}

/**
 * Plan the upload: match every row, classify every date, and do the LWP math.
 *
 * THE RULES, and why each one exists:
 *
 *  • A date that already carries a LEAVE_UPLOAD debit for the same employee,
 *    type and date is ALREADY_APPLIED - nothing is written again. Re-importing
 *    the same file (or a file that overlaps an earlier one) is therefore
 *    idempotent date by date, and the count of already-applied days is shown.
 *
 *  • A date that already has an UNRELATED attendance row is a CLASH: the
 *    status is reported and never overwritten, and no leave is debited for
 *    it. A day the employee worked must not become a leave day, and it must
 *    not cost leave balance either.
 *
 *  • Locked attendance (locked_at) and dates in a LOCKED payroll period are
 *    refused the same way - the database would reject the write anyway.
 *
 *  • Balance is consumed in file order with a RUNNING projection per
 *    employee+type, so two rows for the same person can never together
 *    overdraw. Anything beyond the (floored) balance becomes LWP, visibly.
 */
export function planLeaveUpload(input: PlanLeaveUploadInput): LeaveUploadPlan {
  const employeesById = new Map(input.employees.map((employee) => [employee.id, employee]));
  const typesById = new Map(input.leaveTypes.map((type) => [type.id, type]));
  const typesByCode = new Map(input.leaveTypes.map((type) => [type.code.toLowerCase(), type]));

  const resolveDefaultType = (): UploadLeaveType | null => {
    const wanted = input.defaultLeaveType;
    if (!wanted) return null;
    if (wanted.id) return typesById.get(wanted.id) ?? null;
    if (wanted.code) return typesByCode.get(wanted.code.toLowerCase()) ?? null;
    return null;
  };
  const defaultType = resolveDefaultType();

  // Running ledger projection per employee+type, in hundredths. It starts at
  // the balance read from the ledger and only ever moves by what this upload
  // actually takes from it.
  const projected = new Map<string, number>();
  const initial = new Map<string, number>();
  for (const [key, days] of input.balances) {
    const hundredths = toHundredths(days);
    projected.set(key, hundredths);
    initial.set(key, hundredths);
  }
  const balanceAt = (key: string): number => projected.get(key) ?? 0;

  const confirmations = input.confirmations ?? new Map<number, string>();
  const lockedPeriods = input.lockedPeriods ?? [];
  // Dates this upload itself has claimed, so a second row naming the same day
  // cannot write it twice (the second write would be a duplicate debit).
  const claimed = new Set<string>();

  const rows: PlannedRow[] = [];
  const rollups = new Map<string, EmployeeBalanceRollup>();

  for (const parsed of input.rows) {
    const issues: UploadIssue[] = [...parsed.issues];

    // ── leave type ──
    let leaveType: UploadLeaveType | null = null;
    if (parsed.leaveTypeId) {
      leaveType = typesById.get(parsed.leaveTypeId) ?? null;
      if (!leaveType) {
        issues.push(rowIssue(parsed.rowNumber, 'UNKNOWN_LEAVE_TYPE', 'the leave type id is not a leave type of this tenant'));
      }
    } else if (parsed.leaveTypeCode) {
      leaveType = typesByCode.get(parsed.leaveTypeCode.toLowerCase()) ?? null;
      if (!leaveType) {
        // The leave type CODE is not personal data - it is the column value the
        // operator has to fix, so it is the one cell a message may carry.
        issues.push(rowIssue(parsed.rowNumber, 'UNKNOWN_LEAVE_TYPE', `leave type "${parsed.leaveTypeCode}" does not exist in this tenant`));
      }
    } else if (defaultType) {
      leaveType = defaultType;
    } else if (input.defaultLeaveType?.code) {
      issues.push(rowIssue(parsed.rowNumber, 'UNKNOWN_LEAVE_TYPE', `leave type "${input.defaultLeaveType.code}" does not exist in this tenant`));
    } else if (input.defaultLeaveType?.id) {
      issues.push(rowIssue(parsed.rowNumber, 'UNKNOWN_LEAVE_TYPE', 'the default leave type id is not a leave type of this tenant'));
    } else {
      issues.push(rowIssue(parsed.rowNumber, 'LEAVE_TYPE_REQUIRED', 'no leave type: send ?type=PL or a Leave Type column'));
    }

    // ── employee match (and a human's confirmation) ──
    const match = matchUploadEmployee(parsed, input.employees);
    let employeeId = match.employeeId;
    let confirmedByHuman = false;
    let matchReason = match.reason;
    if (match.outcome === 'NEEDS_DECISION' && employeeId === null) {
      const confirmed = confirmations.get(parsed.rowNumber);
      if (confirmed !== undefined) {
        if (employeesById.has(confirmed)) {
          employeeId = confirmed;
          confirmedByHuman = true;
          matchReason = 'CONFIRMED_BY_HUMAN';
        } else {
          issues.push(
            rowIssue(parsed.rowNumber, 'CONFIRMATION_UNKNOWN_EMPLOYEE', 'the confirmation names an employee that is not in this tenant'),
          );
        }
      }
    }

    // ── locked payroll periods refuse the whole row ──
    const weighted = parsed.dates.filter((date) => date.weightHundredths > 0);
    const lockedDate = weighted.find((date) => dateInLockedPeriod(date.date, lockedPeriods));
    if (lockedDate) {
      issues.push(
        rowIssue(parsed.rowNumber, 'PERIOD_LOCKED', `${lockedDate.date} falls in a locked payroll period - correct it there`),
      );
    }

    const blocked = issues.length > 0;
    const readyToPost = !blocked && employeeId !== null;
    // A row that is not confirmed may still be CHECKED against its suggestion:
    // a clash is worth showing before the human decides.
    const checkEmployeeId = employeeId ?? match.suggestedEmployeeId;

    // ── per-date classification ──
    const plannedDates: PlannedDate[] = [];
    const writable: PlannedDate[] = [];
    let clashHundredths = 0;
    let alreadyHundredths = 0;
    let duplicateHundredths = 0;

    for (const date of parsed.dates) {
      const weight = date.weightHundredths;
      if (weight === 0) {
        plannedDates.push({ date: date.date, weightHundredths: 0, paidHundredths: 0, lwpHundredths: 0, action: 'NO_ALLOCATION', attendanceStatus: null, existingStatus: null });
        continue;
      }
      if (dateInLockedPeriod(date.date, lockedPeriods)) {
        plannedDates.push({ date: date.date, weightHundredths: weight, paidHundredths: 0, lwpHundredths: 0, action: 'PERIOD_LOCKED', attendanceStatus: null, existingStatus: null });
        continue;
      }
      if (blocked) {
        plannedDates.push({ date: date.date, weightHundredths: weight, paidHundredths: 0, lwpHundredths: 0, action: 'ROW_ERROR', attendanceStatus: null, existingStatus: null });
        continue;
      }
      if (!checkEmployeeId || !leaveType) {
        plannedDates.push({ date: date.date, weightHundredths: weight, paidHundredths: 0, lwpHundredths: 0, action: 'PENDING_CONFIRMATION', attendanceStatus: null, existingStatus: null });
        continue;
      }
      const debitKey = uploadDebitKey(checkEmployeeId, leaveType.id, date.date);
      if (input.appliedUploadDebits.has(debitKey)) {
        alreadyHundredths += weight;
        plannedDates.push({ date: date.date, weightHundredths: weight, paidHundredths: 0, lwpHundredths: 0, action: 'ALREADY_APPLIED', attendanceStatus: null, existingStatus: null });
        continue;
      }
      if (claimed.has(attendanceKey(checkEmployeeId, date.date))) {
        duplicateHundredths += weight;
        plannedDates.push({ date: date.date, weightHundredths: weight, paidHundredths: 0, lwpHundredths: 0, action: 'DUPLICATE_IN_FILE', attendanceStatus: null, existingStatus: null });
        continue;
      }
      const existing = input.existingAttendance.get(attendanceKey(checkEmployeeId, date.date));
      if (existing) {
        clashHundredths += weight;
        plannedDates.push({
          date: date.date,
          weightHundredths: weight,
          paidHundredths: 0,
          lwpHundredths: 0,
          action: 'CLASH',
          attendanceStatus: null,
          existingStatus: existing.locked ? 'LOCKED' : existing.status,
        });
        continue;
      }
      const entry: PlannedDate = {
        date: date.date,
        weightHundredths: weight,
        paidHundredths: 0,
        lwpHundredths: 0,
        action: readyToPost ? 'WRITE' : 'PENDING_CONFIRMATION',
        attendanceStatus: null,
        existingStatus: null,
      };
      plannedDates.push(entry);
      writable.push(entry);
    }

    // ── balance / LWP math (only for rows that will post) ──
    const balanceKey = checkEmployeeId && leaveType ? ledgerKey(checkEmployeeId, leaveType.id) : null;
    const balanceBeforeHundredths = balanceKey ? balanceAt(balanceKey) : 0;
    let paidHundredths = 0;
    let lwpHundredths = 0;
    let attendancePaidLeaveRows = 0;

    if (readyToPost && balanceKey) {
      const writableTotal = writable.reduce((total, date) => total + date.weightHundredths, 0);
      const available = Math.max(0, balanceBeforeHundredths);
      // Floor to a half day: see the module comment - attendance can only
      // express LOP in half days, and parity with payroll is the promise.
      paidHundredths = quantiseToHalfDayDown(Math.min(writableTotal, available));
      lwpHundredths = writableTotal - paidHundredths;

      let remainingPaid = paidHundredths;
      for (const date of writable) {
        const paid = Math.min(date.weightHundredths, remainingPaid);
        remainingPaid -= paid;
        date.paidHundredths = paid;
        date.lwpHundredths = date.weightHundredths - paid;
        date.attendanceStatus = attendanceStatusFor(date.weightHundredths, paid);
        // THE INVARIANT: the status we write costs exactly the LWP we report.
        // A violation is a bug in this module, not a bad file - throw.
        const statusLop = lopWeightFor(date.attendanceStatus) * HUNDREDTHS_PER_DAY;
        if (statusLop !== date.lwpHundredths) {
          throw new Error(
            `leave upload invariant broken: status ${date.attendanceStatus} costs ${statusLop} but LWP is ${date.lwpHundredths}`,
          );
        }
        if (date.attendanceStatus === 'PAID_LEAVE') attendancePaidLeaveRows += 1;
        claimed.add(attendanceKey(checkEmployeeId!, date.date));
      }
      projected.set(balanceKey, balanceBeforeHundredths - paidHundredths);
    }

    // A confirmed fuzzy row becomes READY - it needed a decision and got one -
    // and `confirmedByHuman` records that the match was a human's, not the
    // matcher's.
    const outcome: PlannedRow['outcome'] = blocked
      ? 'ERROR'
      : employeeId !== null
        ? 'READY'
        : 'NEEDS_DECISION';

    const planned: PlannedRow = {
      rowNumber: parsed.rowNumber,
      rowKey: parsed.rowKey,
      outcome,
      readyToPost,
      confirmedByHuman,
      matchMethod: match.method,
      matchReason,
      employeeId,
      suggestedEmployeeId: match.suggestedEmployeeId,
      suggestedMethod: match.suggestedMethod,
      leaveTypeId: leaveType?.id ?? null,
      leaveTypeCode: leaveType?.code ?? null,
      from: parsed.from,
      to: parsed.to,
      halfDay: parsed.halfDay,
      reason: parsed.reason,
      daysRequested: hundredthsToDays(parsed.daysRequested),
      paidFromBalanceDays: hundredthsToDays(paidHundredths),
      lwpDays: hundredthsToDays(lwpHundredths),
      clashDays: hundredthsToDays(clashHundredths),
      alreadyAppliedDays: hundredthsToDays(alreadyHundredths),
      duplicateDays: hundredthsToDays(duplicateHundredths),
      halfDays: parsed.halfDay ? 1 : 0,
      paidLeaveLedgerDays: hundredthsToDays(paidHundredths),
      attendancePaidLeaveRows,
      balanceBefore: balanceKey ? hundredthsToDays(balanceBeforeHundredths) : null,
      balanceAfter: balanceKey ? hundredthsToDays(balanceAt(balanceKey)) : null,
      dates: plannedDates,
      payableDaysEffect: {
        lopDaysAdded: hundredthsToDays(lwpHundredths),
        paidLeaveDaysAdded: hundredthsToDays(paidHundredths),
        netChangeInPayableDaysUnderFixedDivisor30: -hundredthsToDays(lwpHundredths),
      },
      issues,
    };
    rows.push(planned);

    if (readyToPost && employeeId && leaveType) {
      const key = ledgerKey(employeeId, leaveType.id);
      const entry = rollups.get(key) ?? {
        employeeId,
        leaveTypeId: leaveType.id,
        leaveTypeCode: leaveType.code,
        balanceBefore: hundredthsToDays(initial.get(key) ?? 0),
        balanceAfter: 0,
        daysRequested: 0,
        paidFromBalanceDays: 0,
        lwpDays: 0,
        clashDays: 0,
        alreadyAppliedDays: 0,
        halfDays: 0,
        lopDaysAdded: 0,
        rows: 0,
      };
      entry.balanceAfter = hundredthsToDays(balanceAt(key));
      entry.daysRequested = round2(entry.daysRequested + planned.daysRequested);
      entry.paidFromBalanceDays = round2(entry.paidFromBalanceDays + planned.paidFromBalanceDays);
      entry.lwpDays = round2(entry.lwpDays + planned.lwpDays);
      entry.clashDays = round2(entry.clashDays + planned.clashDays);
      entry.alreadyAppliedDays = round2(entry.alreadyAppliedDays + planned.alreadyAppliedDays);
      entry.halfDays += planned.halfDays;
      entry.lopDaysAdded = round2(entry.lopDaysAdded + planned.payableDaysEffect.lopDaysAdded);
      entry.rows += 1;
      rollups.set(key, entry);
    }
  }

  const totals = {
    rows: rows.length,
    ready: rows.filter((row) => row.outcome === 'READY').length,
    needsDecision: rows.filter((row) => row.outcome === 'NEEDS_DECISION').length,
    errors: rows.filter((row) => row.outcome === 'ERROR').length,
    readyToPost: rows.filter((row) => row.readyToPost).length,
    daysRequested: round2(rows.reduce((total, row) => total + row.daysRequested, 0)),
    paidFromBalanceDays: round2(rows.reduce((total, row) => total + row.paidFromBalanceDays, 0)),
    lwpDays: round2(rows.reduce((total, row) => total + row.lwpDays, 0)),
    clashDays: round2(rows.reduce((total, row) => total + row.clashDays, 0)),
    alreadyAppliedDays: round2(rows.reduce((total, row) => total + row.alreadyAppliedDays, 0)),
    halfDays: rows.reduce((total, row) => total + row.halfDays, 0),
    lopDaysAdded: round2(rows.reduce((total, row) => total + row.payableDaysEffect.lopDaysAdded, 0)),
  };

  return {
    rows,
    employeeRollup: [...rollups.values()],
    totals,
    issues: rows.flatMap((row) => row.issues),
  };
}

/** Two-decimal rounding for the day aggregates (the parts are exact). */
function round2(value: number): number {
  return Math.round(value * 100) / 100;
}
