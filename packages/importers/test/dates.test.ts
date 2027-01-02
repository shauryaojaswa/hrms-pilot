import { describe, expect, it } from 'vitest';
import { parseSpreadsheetDate, type DateOrder } from '../src/dates.js';

const DAY_FIRST = { order: 'DAY_FIRST' as DateOrder };
const MONTH_FIRST = { order: 'MONTH_FIRST' as DateOrder };

describe('spreadsheet dates: the empty cell', () => {
  const empties: Array<[string, unknown]> = [
    ['null', null],
    ['undefined', undefined],
    ['an empty string', ''],
    ['a string of spaces', '   '],
  ];

  it.each(empties)('reads %s as EMPTY, with no code', (_label, cell) => {
    const parsed = parseSpreadsheetDate(cell);
    expect(parsed.status).toBe('EMPTY');
    expect(parsed.value).toBeNull();
    expect(parsed.code).toBeNull();
  });
});

describe('spreadsheet dates: the placeholder', () => {
  const placeholders = [
    '#N/A',
    '#VALUE!',
    '#REF!',
    '#DIV/0!',
    '#NAME?',
    '#NULL!',
    '#NUM!',
    '-',
    '--',
    'NA',
    'N/A',
    'nil',
    'null',
    'none',
  ];

  it.each(placeholders)('reads %s as EMPTY with DATE_PLACEHOLDER', (text) => {
    const parsed = parseSpreadsheetDate(text);
    expect(parsed.status).toBe('EMPTY');
    expect(parsed.code).toBe('DATE_PLACEHOLDER');
    expect(parsed.value).toBeNull();
  });

  it('reads a placeholder whatever its case, and whatever its spaces', () => {
    expect(parseSpreadsheetDate('  Nil  ').code).toBe('DATE_PLACEHOLDER');
    expect(parseSpreadsheetDate('NONE').code).toBe('DATE_PLACEHOLDER');
    expect(parseSpreadsheetDate('#ref!').code).toBe('DATE_PLACEHOLDER');
  });
});

describe('spreadsheet dates: a date in a cell', () => {
  it('reads a Date as the day it names, in UTC', () => {
    const parsed = parseSpreadsheetDate(new Date(Date.UTC(1990, 4, 17)));
    expect(parsed.status).toBe('OK');
    expect(parsed.value).toBe('1990-05-17');
    expect(parsed.code).toBeNull();
  });

  it('reads only the date part of a Date that carries a time', () => {
    const parsed = parseSpreadsheetDate(new Date(Date.UTC(1990, 4, 17, 13, 45, 30)));
    expect(parsed.status).toBe('OK');
    expect(parsed.value).toBe('1990-05-17');
  });
});

describe('spreadsheet dates: an Excel serial number', () => {
  const serials: Array<[number, string]> = [
    [45292, '2024-01-01'],
    [45000, '2023-03-15'],
    [44927, '2023-01-01'],
  ];

  it.each(serials)('reads the serial %i as %s', (serial, expected) => {
    const parsed = parseSpreadsheetDate(serial);
    expect(parsed.status).toBe('OK');
    expect(parsed.value).toBe(expected);
    expect(parsed.code).toBeNull();
  });

  it('reads only the day of a serial that carries a time', () => {
    expect(parseSpreadsheetDate(45292.5).value).toBe('2024-01-01');
  });

  it('never reads a bare year as a serial date', () => {
    // 2024 as a serial is the middle of 1905. A cell that holds a year
    // holds a year, and a date of birth is never guessed.
    for (const year of [1900, 2024, 2100]) {
      const parsed = parseSpreadsheetDate(year);
      expect(parsed.status).toBe('INVALID');
      expect(parsed.code).toBe('DATE_YEAR_ONLY');
      expect(parsed.value).toBeNull();
    }
  });

  it('never reads a bare year, typed as text, as a date either', () => {
    const parsed = parseSpreadsheetDate('2024');
    expect(parsed.status).toBe('INVALID');
    expect(parsed.code).toBe('DATE_YEAR_ONLY');
    expect(parsed.value).toBeNull();
  });

  it('refuses a number that is not a date at all', () => {
    const parsed = parseSpreadsheetDate(4_000_000);
    expect(parsed.status).toBe('INVALID');
    expect(parsed.code).toBe('DATE_UNPARSEABLE');
  });
});

describe('spreadsheet dates: the ISO forms', () => {
  const iso: Array<[string, string]> = [
    ['2024-01-31', '2024-01-31'],
    ['2024-01-31T10:30', '2024-01-31'],
    ['2024-01-31T10:30:45', '2024-01-31'],
    ['2024-01-31T10:30:45.123Z', '2024-01-31'],
    ['2024-01-31 10:30', '2024-01-31'],
    ['2024-01-31 10:30:45', '2024-01-31'],
  ];

  it.each(iso)('reads %s as %s', (text, expected) => {
    const parsed = parseSpreadsheetDate(text);
    expect(parsed.status).toBe('OK');
    expect(parsed.value).toBe(expected);
    expect(parsed.code).toBeNull();
  });

  it('refuses a day that does not exist', () => {
    const parsed = parseSpreadsheetDate('2024-02-30');
    expect(parsed.status).toBe('INVALID');
    expect(parsed.code).toBe('DATE_IMPOSSIBLE');
  });
});

describe('spreadsheet dates: the numbers with separators', () => {
  const clear: Array<[string, string]> = [
    ['31.12.2024', '2024-12-31'],
    ['31-12-2024', '2024-12-31'],
    ['31/12/2024', '2024-12-31'],
    ['13/02/2024', '2024-02-13'],
    ['02/29/2024', '2024-02-29'],
  ];

  it.each(clear)('reads %s as %s', (text, expected) => {
    const parsed = parseSpreadsheetDate(text);
    expect(parsed.status).toBe('OK');
    expect(parsed.value).toBe(expected);
    expect(parsed.code).toBeNull();
  });

  it('says AMBIGUOUS when both numbers could be the month, and they differ', () => {
    const parsed = parseSpreadsheetDate('03/04/2020');
    expect(parsed.status).toBe('AMBIGUOUS');
    expect(parsed.code).toBe('DATE_AMBIGUOUS');
    // The day-first reading is the default: 3 April 2020.
    expect(parsed.value).toBe('2020-04-03');
  });

  it('reads the month-first reading when that is what the caller asked for', () => {
    const parsed = parseSpreadsheetDate('03/04/2020', MONTH_FIRST);
    expect(parsed.status).toBe('AMBIGUOUS');
    expect(parsed.code).toBe('DATE_AMBIGUOUS');
    // The month-first reading: 3 March 2020.
    expect(parsed.value).toBe('2020-03-04');
  });

  it('reads the day-first reading when that is what the caller asked for', () => {
    expect(parseSpreadsheetDate('03/04/2020', DAY_FIRST).value).toBe('2020-04-03');
  });

  it('reads a date whose two readings are the same date as OK', () => {
    const parsed = parseSpreadsheetDate('03/03/2020');
    expect(parsed.status).toBe('OK');
    expect(parsed.value).toBe('2020-03-03');
    expect(parsed.code).toBeNull();
  });

  it('refuses a day that does not exist', () => {
    const parsed = parseSpreadsheetDate('31/02/2024');
    expect(parsed.status).toBe('INVALID');
    expect(parsed.code).toBe('DATE_IMPOSSIBLE');
    expect(parsed.value).toBeNull();
  });

  it('refuses a month that is not a month', () => {
    const parsed = parseSpreadsheetDate('13/13/2024');
    expect(parsed.status).toBe('INVALID');
    expect(parsed.code).toBe('DATE_IMPOSSIBLE');
  });
});

describe('spreadsheet dates: the named months', () => {
  const named: Array<[string, string]> = [
    ['5-Jan-2020', '2020-01-05'],
    ['5-Jan-20', '2020-01-05'],
    ['5 Jan 2020', '2020-01-05'],
    ['1st Dec 2020', '2020-12-01'],
    ["1st Dec'2020", '2020-12-01'],
    ['24th August 2026', '2026-08-24'],
    ['1st Jan 2026', '2026-01-01'],
    ['2nd Feb 2026', '2026-02-02'],
    ['3rd Mar 2026', '2026-03-03'],
    ['4th Apr 2026', '2026-04-04'],
    ['Jan 5, 2020', '2020-01-05'],
    ['January 5, 2020', '2020-01-05'],
    ['5 December 2020', '2020-12-05'],
  ];

  it.each(named)('reads %s as %s', (text, expected) => {
    const parsed = parseSpreadsheetDate(text);
    expect(parsed.status).toBe('OK');
    expect(parsed.value).toBe(expected);
    expect(parsed.code).toBeNull();
  });

  it('reads a two-digit year as 2000-2068 or 1969-1999', () => {
    expect(parseSpreadsheetDate('5-Jan-68').value).toBe('2068-01-05');
    expect(parseSpreadsheetDate('5-Jan-69').value).toBe('1969-01-05');
    expect(parseSpreadsheetDate('5-Jan-00').value).toBe('2000-01-05');
    expect(parseSpreadsheetDate('5-Jan-99').value).toBe('1999-01-05');
  });

  it('reads a two-digit year in numeric dates with the same 1969-2068 window', () => {
    expect(parseSpreadsheetDate('14/03/88').value).toBe('1988-03-14');
    expect(parseSpreadsheetDate('14/03/24').value).toBe('2024-03-14');
    expect(parseSpreadsheetDate('14.03.69').value).toBe('1969-03-14');
    expect(parseSpreadsheetDate('31/02/24').value).toBeNull(); // impossible day still refused
    expect(parseSpreadsheetDate('05/04/24').value).toBe('2024-04-05'); // DAY_FIRST default
  });

  it('refuses a day that does not exist', () => {
    expect(parseSpreadsheetDate('31-Feb-2024').code).toBe('DATE_IMPOSSIBLE');
  });
});

describe('spreadsheet dates: everything else', () => {
  const unparseable = ['not a date', '12/2024', 'Jan', '01-02'];

  it.each(unparseable)('refuses %s', (text) => {
    const parsed = parseSpreadsheetDate(text);
    expect(parsed.status).toBe('INVALID');
    expect(parsed.code).toBe('DATE_UNPARSEABLE');
    expect(parsed.value).toBeNull();
  });

  it('refuses a date that cannot exist', () => {
    expect(parseSpreadsheetDate('2024-13-01').code).toBe('DATE_IMPOSSIBLE');
    expect(parseSpreadsheetDate('00/00/0000').code).toBe('DATE_IMPOSSIBLE');
  });

  it('refuses a year nobody was born in', () => {
    expect(parseSpreadsheetDate('1800-01-01').code).toBe('DATE_IMPOSSIBLE');
    expect(parseSpreadsheetDate('2101-01-01').code).toBe('DATE_IMPOSSIBLE');
    expect(parseSpreadsheetDate('31-12-1899').code).toBe('DATE_IMPOSSIBLE');
  });

  it('refuses a cell that holds neither a date nor a number', () => {
    expect(parseSpreadsheetDate(true).code).toBe('DATE_UNPARSEABLE');
    expect(parseSpreadsheetDate({}).code).toBe('DATE_UNPARSEABLE');
  });
});

describe('spreadsheet dates: the raw text never travels', () => {
  it('carries a fixed machine code and nothing else', () => {
    const cells: unknown[] = [
      '31/02/2024',
      '03/04/2020',
      '24th August 2026',
      2024,
      '#N/A',
      'not a date',
      new Date(Date.UTC(1990, 4, 17)),
    ];
    const codes = new Set([
      'DATE_AMBIGUOUS',
      'DATE_IMPOSSIBLE',
      'DATE_PLACEHOLDER',
      'DATE_UNPARSEABLE',
      'DATE_YEAR_ONLY',
    ]);
    for (const cell of cells) {
      const parsed = parseSpreadsheetDate(cell);
      if (parsed.code !== null) expect(codes.has(parsed.code)).toBe(true);
      // The cell's own text is nowhere in the result.
      expect(JSON.stringify(parsed)).not.toContain('2024');
      expect(JSON.stringify(parsed)).not.toContain('August');
    }
  });
});
