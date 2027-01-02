/**
 * Dates in an imported spreadsheet.
 *
 * A date of birth, a date of joining and a date of leaving are read from a
 * file somebody typed by hand: "03/04/2020" may be the 3rd of April or the
 * 4th of March, and the file does not say. Guessing silently is how a wrong
 * date of birth ends up on a payslip, so this parser NEVER guesses:
 *
 *   • when two readings are possible it says AMBIGUOUS, and the caller
 *     decides (or asks the operator);
 *   • when the reading it chose is impossible it says INVALID;
 *   • when a cell holds a bare year it refuses to read it as a date at all.
 *
 * The raw text of a cell NEVER travels in the result. A date of birth is
 * personal data, and an error that quotes the cell puts it into a log file,
 * an email and a ticket. The result carries a fixed machine code and nothing
 * else.
 */

/** Which reading wins when a date can be read two ways. */
export type DateOrder = 'DAY_FIRST' | 'MONTH_FIRST';

export type ParsedDateStatus = 'OK' | 'EMPTY' | 'AMBIGUOUS' | 'INVALID';

export interface ParsedDate {
  /** 'YYYY-MM-DD' when the status is OK or AMBIGUOUS, otherwise null. */
  value: string | null;
  status: ParsedDateStatus;
  /** A fixed machine code. Never the cell's own text. */
  code: string | null;
}

const MS_PER_DAY = 86_400_000;

/**
 * The Excel epoch, with the leap-year bug built in.
 *
 * Excel believes 1900 was a leap year, so its own numbering carries a
 * February 29th that never existed and every serial date from March 1900
 * onwards sits one day behind the true calendar. Anchoring at 1899-12-30
 * reproduces Excel's numbering exactly, so a serial read out of a file lands
 * on the day Excel itself shows.
 */
const EXCEL_EPOCH_MS = Date.UTC(1899, 11, 30);

/** 9999-12-31, the last date Excel can number. */
const MAX_EXCEL_SERIAL = 2_958_465;

/** Nobody was born before 1900, and no payroll runs past 2100. */
const MIN_PLAUSIBLE_YEAR = 1900;
const MAX_PLAUSIBLE_YEAR = 2100;

const DATE_AMBIGUOUS = 'DATE_AMBIGUOUS';
const DATE_IMPOSSIBLE = 'DATE_IMPOSSIBLE';
const DATE_PLACEHOLDER = 'DATE_PLACEHOLDER';
const DATE_UNPARSEABLE = 'DATE_UNPARSEABLE';
const DATE_YEAR_ONLY = 'DATE_YEAR_ONLY';

/**
 * The text a cell holds when it holds no date at all: a spreadsheet error,
 * a dash, or the word "nil". These are EMPTY, not INVALID - there is
 * nothing wrong with the file, there is simply no date in the cell.
 */
const PLACEHOLDER_TEXT = new Set([
  '#n/a',
  '#value!',
  '#ref!',
  '#div/0!',
  '#name?',
  '#null!',
  '#num!',
  '-',
  '--',
  'na',
  'n/a',
  'nil',
  'null',
  'none',
]);

const MONTHS: Record<string, number> = {
  jan: 1,
  january: 1,
  feb: 2,
  february: 2,
  mar: 3,
  march: 3,
  apr: 4,
  april: 4,
  may: 5,
  jun: 6,
  june: 6,
  jul: 7,
  july: 7,
  aug: 8,
  august: 8,
  sep: 9,
  sept: 9,
  september: 9,
  oct: 10,
  october: 10,
  nov: 11,
  november: 11,
  dec: 12,
  december: 12,
};

/** 'YYYY-MM-DD', with an optional time of day. */
const ISO_DATE =
  /^(\d{4})-(\d{2})-(\d{2})(?:[T ](\d{2}):(\d{2})(?::(\d{2})(?:\.\d{1,3})?)?(?:Z|[+-]\d{2}:\d{2})?)?$/;

/** 'd/m/YYYY', 'd-m-YYYY' or 'd.m.YYYY' - one to two digits, one separator, 2- or 4-digit year. */
const NUMERIC_DATE = /^(\d{1,2})([.\-/])(\d{1,2})\2(\d{4}|\d{2})$/;

/** 'Jan 5, 2020' / 'January 5 2020'. */
const MONTH_FIRST = /^([A-Za-z]{3,9})\.?\s*[-./ ]\s*(\d{1,2})(?:st|nd|rd|th)?\s*[-./']?\s*,?\s*(\d{4}|\d{2})$/;

/** '5 Jan 2020' / '1st Dec 2020' / "24th August 2026" / "1st Dec'2020". */
const DAY_FIRST =
  /^(\d{1,2})(?:st|nd|rd|th)?\s*[-./ ]\s*([A-Za-z]{3,9})\.?\s*[-./']?\s*,?\s*'?(\d{4}|\d{2})$/;

/** A cell that holds nothing but a year. */
const YEAR_ONLY = /^\d{4}$/;

/**
 * Read a date out of a spreadsheet cell.
 *
 * The result never quotes the cell: a code says what is wrong, and the
 * operator reads the cell in the file they still have.
 */
export function parseSpreadsheetDate(cell: unknown, options?: { order?: DateOrder }): ParsedDate {
  const order: DateOrder = options?.order === 'MONTH_FIRST' ? 'MONTH_FIRST' : 'DAY_FIRST';

  if (cell === null || cell === undefined) return { value: null, status: 'EMPTY', code: null };

  if (cell instanceof Date) {
    if (Number.isNaN(cell.getTime())) {
      return { value: null, status: 'INVALID', code: DATE_UNPARSEABLE };
    }
    // The date part of the timestamp, in UTC, exactly as the workbook means it.
    return fromDate(cell);
  }

  if (typeof cell === 'number') return parseSerialDate(cell);

  if (typeof cell === 'string') return parseTextDate(cell, order);

  return { value: null, status: 'INVALID', code: DATE_UNPARSEABLE };
}

/**
 * A number in a cell is an Excel serial date - unless it is a bare year.
 *
 * "2024" in a cell is a year somebody typed, not the 4th of July 1905, and
 * reading it as a serial would invent a date of birth out of nothing.
 */
function parseSerialDate(serial: number): ParsedDate {
  if (!Number.isFinite(serial)) {
    return { value: null, status: 'INVALID', code: DATE_UNPARSEABLE };
  }
  if (serial >= 1900 && serial <= 2100) {
    return { value: null, status: 'INVALID', code: DATE_YEAR_ONLY };
  }
  if (serial < 1 || serial > MAX_EXCEL_SERIAL) {
    return { value: null, status: 'INVALID', code: DATE_UNPARSEABLE };
  }
  const date = new Date(EXCEL_EPOCH_MS + Math.floor(serial) * MS_PER_DAY);
  return fromDate(date);
}

/** Read a date out of the text of a cell. */
function parseTextDate(text: string, order: DateOrder): ParsedDate {
  const trimmed = text.trim();
  if (trimmed === '') return { value: null, status: 'EMPTY', code: null };

  const lower = trimmed.toLowerCase();
  if (PLACEHOLDER_TEXT.has(lower)) {
    return { value: null, status: 'EMPTY', code: DATE_PLACEHOLDER };
  }

  // A bare year is a year, however it was typed.
  if (YEAR_ONLY.test(trimmed)) {
    const year = Number(trimmed);
    if (year >= MIN_PLAUSIBLE_YEAR && year <= MAX_PLAUSIBLE_YEAR) {
      return { value: null, status: 'INVALID', code: DATE_YEAR_ONLY };
    }
  }

  const iso = ISO_DATE.exec(trimmed);
  if (iso) return parseIsoDate(iso);

  const numeric = NUMERIC_DATE.exec(trimmed);
  if (numeric) return parseNumericDate(numeric, order);

  const named = parseNamedDate(trimmed);
  if (named) return named;

  return { value: null, status: 'INVALID', code: DATE_UNPARSEABLE };
}

/** '2024-01-31', '2024-01-31T10:30', '2024-01-31 10:30:45'. */
function parseIsoDate(match: RegExpExecArray): ParsedDate {
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const hours = match[4] === undefined ? 0 : Number(match[4]);
  const minutes = match[5] === undefined ? 0 : Number(match[5]);
  const seconds = match[6] === undefined ? 0 : Number(match[6]);
  if (hours > 23 || minutes > 59 || seconds > 59) {
    return { value: null, status: 'INVALID', code: DATE_IMPOSSIBLE };
  }
  const date = buildDate(year, month, day);
  if (!date) return { value: null, status: 'INVALID', code: DATE_IMPOSSIBLE };
  return fromDate(date);
}

/**
 * '03/04/2020' - and the two readings it can have.
 *
 * When both numbers could be a month, and they differ, the file does not say
 * which one is the day: the result is AMBIGUOUS and carries the reading the
 * caller asked for. When only one reading is possible (one of the numbers is
 * bigger than 12) the file DID say, and the date is simply read.
 */
function parseNumericDate(match: RegExpExecArray, order: DateOrder): ParsedDate {
  const first = Number(match[1]);
  const second = Number(match[3]);
  // A two-digit year follows the same 1969-2068 window as a named date
  // ("14/03/88" is 1988-03-14, "14/03/24" is 2024-03-14).
  const year = expandYear(match[4] ?? '');

  const firstCouldBeMonth = first >= 1 && first <= 12;
  const secondCouldBeMonth = second >= 1 && second <= 12;

  if (firstCouldBeMonth && secondCouldBeMonth) {
    if (first === second) {
      // Both readings are the same day: there is nothing to disambiguate.
      const date = buildDate(year, first, first);
      if (!date) return { value: null, status: 'INVALID', code: DATE_IMPOSSIBLE };
      return fromDate(date);
    }
    const chosen =
      order === 'MONTH_FIRST' ? { day: second, month: first } : { day: first, month: second };
    const date = buildDate(year, chosen.month, chosen.day);
    if (!date) return { value: null, status: 'INVALID', code: DATE_IMPOSSIBLE };
    return fromDateWithStatus(date, 'AMBIGUOUS');
  }

  // Exactly one reading is possible, so the file did say which is the day.
  const only = firstCouldBeMonth ? { day: second, month: first } : { day: first, month: second };
  const date = buildDate(year, only.month, only.day);
  if (!date) return { value: null, status: 'INVALID', code: DATE_IMPOSSIBLE };
  return fromDate(date);
}

/**
 * A date that names its month: '5 Jan 2020', '1st Dec 2020', "24th August
 * 2026", "1st Dec'2020", 'Jan 5, 2020'.
 *
 * A two-digit year is read the way the rest of the world reads it: 00-68 are
 * 2000-2068, and 69-99 are 1969-1999.
 */
function parseNamedDate(text: string): ParsedDate | null {
  const monthFirst = MONTH_FIRST.exec(text);
  if (monthFirst) {
    const month = monthNumber(monthFirst[1] ?? '');
    if (month !== null) {
      const date = buildDate(expandYear(monthFirst[3] ?? ''), month, Number(monthFirst[2]));
      if (!date) return { value: null, status: 'INVALID', code: DATE_IMPOSSIBLE };
      return fromDate(date);
    }
  }

  const dayFirst = DAY_FIRST.exec(text);
  if (dayFirst) {
    const month = monthNumber(dayFirst[2] ?? '');
    if (month !== null) {
      const date = buildDate(expandYear(dayFirst[3] ?? ''), month, Number(dayFirst[1]));
      if (!date) return { value: null, status: 'INVALID', code: DATE_IMPOSSIBLE };
      return fromDate(date);
    }
  }

  return null;
}

/** The number of a month name, or null when the name is not a month. */
function monthNumber(name: string): number | null {
  return MONTHS[name.toLowerCase()] ?? null;
}

/**
 * A four-digit year is a year. A two-digit year is 2000-2068 when it is 68
 * or less, and 1969-1999 when it is 69 or more - the reading the whole
 * world uses, so "5-Jan-20" is the 5th of January 2020.
 */
function expandYear(raw: string): number {
  if (raw.length === 4) return Number(raw);
  const two = Number(raw);
  return two <= 68 ? 2000 + two : 1900 + two;
}

/**
 * Build a date, or null when that day does not exist ('31/02/2024' does
 * not, and neither does '29/02/2023').
 */
function buildDate(year: number, month: number, day: number): Date | null {
  if (!Number.isInteger(year) || year < 1 || year > 9999) return null;
  if (!Number.isInteger(month) || month < 1 || month > 12) return null;
  if (!Number.isInteger(day) || day < 1 || day > 31) return null;
  if (day > daysInMonth(year, month)) return null;
  const date = new Date(Date.UTC(year, month - 1, day));
  // Date.UTC() maps years below 100 into the 1900s; put the year back.
  date.setUTCFullYear(year);
  return date;
}

/** The number of days in a month. */
function daysInMonth(year: number, month: number): number {
  return new Date(Date.UTC(year, month, 0)).getUTCDate();
}

/** A date that is plausible, as 'YYYY-MM-DD'. */
function fromDate(date: Date): ParsedDate {
  const year = date.getUTCFullYear();
  if (year < MIN_PLAUSIBLE_YEAR || year > MAX_PLAUSIBLE_YEAR) {
    return { value: null, status: 'INVALID', code: DATE_IMPOSSIBLE };
  }
  return { value: isoDate(date), status: 'OK', code: null };
}

/** The same, for a date whose reading was a choice. */
function fromDateWithStatus(date: Date, status: 'OK' | 'AMBIGUOUS'): ParsedDate {
  if (status === 'OK') return fromDate(date);
  const year = date.getUTCFullYear();
  if (year < MIN_PLAUSIBLE_YEAR || year > MAX_PLAUSIBLE_YEAR) {
    return { value: null, status: 'INVALID', code: DATE_IMPOSSIBLE };
  }
  return { value: isoDate(date), status: 'AMBIGUOUS', code: DATE_AMBIGUOUS };
}

/** 'YYYY-MM-DD' from the UTC parts of a date. */
function isoDate(date: Date): string {
  const year = date.getUTCFullYear();
  const month = String(date.getUTCMonth() + 1).padStart(2, '0');
  const day = String(date.getUTCDate()).padStart(2, '0');
  return `${year}-${month}-${day}`;
}
