/**
 * Pure property tests (Lane D): spreadsheet cells, headers, money, dates, identifiers.
 *
 * Synthetic strings, numbers and dates only. No files, no DB, no network, no servers.
 * fast-check@5: every fc.assert returns a Promise and is awaited inside an async `it`.
 */
import { describe, expect, it } from 'vitest';
import * as fc from 'fast-check';
import { parseSpreadsheetDate, type DateOrder, type ParsedDate } from '../src/dates.js';
import { parseMoneyCell, rupeesToPaiseExact, type ParsedMoney } from '../src/money.js';
import { parseIdentifier, type IdentifierKind, type ParsedIdentifier } from '../src/identifiers.js';
import { cellToString } from '../src/xlsx.js';
import { normalizeHeader } from '../src/workbook.js';

const RUNS = 300;

const FIXED_MONEY_CODES: ReadonlySet<string> = new Set([
  'MONEY_PRECISION',
  'MONEY_FORMULA',
  'MONEY_FORMAT',
  'MONEY_NEGATIVE',
]);

const FIXED_DATE_CODES: ReadonlySet<string> = new Set([
  'DATE_AMBIGUOUS',
  'DATE_IMPOSSIBLE',
  'DATE_PLACEHOLDER',
  'DATE_UNPARSEABLE',
  'DATE_YEAR_ONLY',
]);

const FIXED_IDENTIFIER_CODES: ReadonlySet<string> = new Set([
  'IDENTIFIER_PLACEHOLDER',
  'IDENTIFIER_NOT_TEXT',
  'AADHAAR_LENGTH',
  'AADHAAR_FORMAT',
  'PAN_FORMAT',
  'UAN_FORMAT',
  'ESIC_FORMAT',
  'MOBILE_FORMAT',
  'IFSC_FORMAT',
  'BANK_ACCOUNT_FORMAT',
  'PF_ACCOUNT_FORMAT',
]);

const DATE_PLACEHOLDERS = new Set([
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

const IDENTIFIER_PLACEHOLDERS = new Set([
  '#n/a',
  '#value!',
  '#ref!',
  '-',
  '--',
  'na',
  'n/a',
  'nil',
  'null',
  'none',
  'not applicable',
  'no esic',
  'out of esic',
  '0',
  '00',
  '0000000000',
]);

const ALL_IDENTIFIER_KINDS: readonly IdentifierKind[] = [
  'AADHAAR',
  'PAN',
  'UAN',
  'ESIC',
  'MOBILE',
  'IFSC',
  'BANK_ACCOUNT',
  'PF_ACCOUNT',
];

// ---------------------------------------------------------------------------
// Independent helpers (never call the modules under test)
// ---------------------------------------------------------------------------

function pad2(n: number): string {
  return String(n).padStart(2, '0');
}

function isLeapYear(year: number): boolean {
  return (year % 4 === 0 && year % 100 !== 0) || year % 400 === 0;
}

function independentDaysInMonth(year: number, month: number): number {
  switch (month) {
    case 1:
      return 31;
    case 2:
      return isLeapYear(year) ? 29 : 28;
    case 3:
      return 31;
    case 4:
      return 30;
    case 5:
      return 31;
    case 6:
      return 30;
    case 7:
      return 31;
    case 8:
      return 31;
    case 9:
      return 30;
    case 10:
      return 31;
    case 11:
      return 30;
    case 12:
      return 31;
    default:
      return 0;
  }
}

function isoOf(year: number, month: number, day: number): string {
  return `${String(year).padStart(4, '0')}-${pad2(month)}-${pad2(day)}`;
}

function isRealCalendarDate(year: number, month: number, day: number): boolean {
  if (!Number.isInteger(year) || year < 1 || year > 9999) return false;
  if (!Number.isInteger(month) || month < 1 || month > 12) return false;
  if (!Number.isInteger(day) || day < 1) return false;
  return day <= independentDaysInMonth(year, month);
}

function groupThousands(digits: string): string {
  const groups: string[] = [];
  for (let end = digits.length; end > 0; end -= 3) {
    groups.unshift(digits.slice(Math.max(0, end - 3), end));
  }
  return groups.join(',');
}

function groupIndian(digits: string): string {
  if (digits.length <= 3) return digits;
  const tail = digits.slice(-3);
  const head = digits.slice(0, -3);
  const groups: string[] = [];
  for (let end = head.length; end > 0; end -= 2) {
    groups.unshift(head.slice(Math.max(0, end - 2), end));
  }
  return `${groups.join(',')},${tail}`;
}

function sprinkle(digits: string, insertions: Array<{ pos: number; token: string }>): string {
  let out = '';
  for (let i = 0; i <= digits.length; i++) {
    for (const ins of insertions) {
      if (ins.pos === i) out += ins.token;
    }
    if (i < digits.length) out += digits[i]!;
  }
  return out;
}

function toMixedCase(s: string, seed: number): string {
  return s
    .split('')
    .map((ch, i) => ((i + seed) % 2 === 0 ? ch.toUpperCase() : ch.toLowerCase()))
    .join('');
}

function digitCharsArb(minLength: number, maxLength: number) {
  return fc
    .array(fc.integer({ min: 0, max: 9 }), { minLength, maxLength })
    .map((arr) => arr.join(''));
}

function digitsOfExactLengthArb(length: number) {
  return digitCharsArb(length, length).filter((s) => s !== '0000000000');
}

function lettersArb(length: number) {
  return fc
    .array(fc.integer({ min: 0, max: 25 }), { minLength: length, maxLength: length })
    .map((arr) => arr.map((n) => String.fromCharCode(65 + n)).join(''));
}

function alnumArb(length: number) {
  return fc
    .array(fc.integer({ min: 0, max: 35 }), { minLength: length, maxLength: length })
    .map((arr) =>
      arr
        .map((n) => (n < 10 ? String(n) : String.fromCharCode(65 + n - 10)))
        .join(''),
    );
}

function validDatePartsArb(yMin: number, yMax: number) {
  return fc
    .tuple(
      fc.integer({ min: yMin, max: yMax }),
      fc.integer({ min: 1, max: 12 }),
      fc.integer({ min: 1, max: 31 }),
    )
    .map(([year, month, day]) => ({ year, month, day }))
    .filter(({ year, month, day }) => isRealCalendarDate(year, month, day))
    .map(({ year, month, day }) => ({ year, month, day, iso: isoOf(year, month, day) }));
}

const validDateObjectArb = fc
  .integer({ min: Date.UTC(1900, 0, 1), max: Date.UTC(2099, 11, 31, 23, 59, 59, 999) })
  .map((ms) => new Date(ms));

// ---------------------------------------------------------------------------

describe('cellToString properties', () => {
  const safeCellArb = fc.oneof(
    fc.constant(null),
    fc.constant(undefined),
    fc.boolean(),
    fc.double(),
    fc.integer(),
    fc.string(),
    validDateObjectArb,
    fc.bigInt(),
    fc.constantFrom(Symbol('a'), Symbol(''), Symbol('synthetic')),
    fc.array(fc.oneof(fc.integer(), fc.string(), fc.boolean(), fc.constant(null)), { maxLength: 5 }),
    fc.array(fc.tuple(fc.integer(), fc.string()), { maxLength: 3 }),
  );

  it('converts cell values to exact strings without throwing', async () => {
    await fc.assert(
      fc.property(safeCellArb, (cell) => {
        const out = cellToString(cell);
        expect(typeof out).toBe('string');
        expect(out).toBe(out.trim());

        if (cell === null || cell === undefined) {
          expect(out).toBe('');
        } else if (cell instanceof Date) {
          expect(out).toBe(cell.toISOString().slice(0, 10));
          expect(out).toMatch(/^\d{4}-\d{2}-\d{2}$/);
        } else if (typeof cell === 'boolean') {
          expect(out).toBe(cell ? 'true' : 'false');
        } else if (typeof cell === 'number') {
          if (!Number.isFinite(cell)) {
            expect(out).toBe('');
          } else {
            expect(out).toBe(String(cell));
            expect(Number(out) === cell).toBe(true);
          }
        } else {
          expect(out).toBe(String(cell).trim());
        }
      }),
      { numRuns: RUNS },
    );
  });

  it('round-trips every finite number, never turns non-finite into zero, and formats dates/booleans', async () => {
    const finiteDoubleArb = fc
      .oneof(
        fc.double({ noNaN: true, noDefaultInfinity: true }),
        fc.constantFrom(
          0,
          -0,
          1,
          -1,
          0.01,
          0.1,
          15_000.5,
          Number.MAX_SAFE_INTEGER,
          Number.MIN_SAFE_INTEGER,
          Number.MAX_VALUE,
          Number.MIN_VALUE,
          1e21,
          1e-7,
        ),
      )
      .filter((n) => Number.isFinite(n));
    const nonFiniteArb = fc.constantFrom(
      Number.NaN,
      Number.POSITIVE_INFINITY,
      Number.NEGATIVE_INFINITY,
    );
    const tupleArb = fc.tuple(
      finiteDoubleArb,
      nonFiniteArb,
      validDateObjectArb,
      fc.boolean(),
      fc.string(),
    );

    await fc.assert(
      fc.property(tupleArb, ([n, nonFinite, date, bool, text]) => {
        const numOut = cellToString(n);
        expect(numOut).toBe(String(n));
        expect(Number(numOut) === n).toBe(true);

        expect(cellToString(nonFinite)).toBe('');
        expect(cellToString(nonFinite)).not.toBe('0');

        expect(cellToString(date)).toBe(date.toISOString().slice(0, 10));
        expect(cellToString(bool)).toBe(bool ? 'true' : 'false');
        expect(cellToString(text)).toBe(text.trim());
      }),
      { numRuns: RUNS },
    );
  });
});

describe('normalizeHeader properties', () => {
  it('is deterministic, idempotent and canonical on arbitrary strings', async () => {
    const specialCharArb = fc.oneof(
      fc.string({ maxLength: 4 }),
      fc.constantFrom(
        '\uFEFF',
        '\u200B',
        '\u200C',
        '\u200D',
        '\u2060',
        '  ',
        '_',
        '-',
        '\u00A0',
        'Σ',
        'İ',
        'Å',
        '1',
      ),
    );
    const headerArb = fc.oneof(
      fc.string({ maxLength: 200 }),
      fc.array(specialCharArb, { maxLength: 25 }).map((parts) => parts.join('')),
    );

    await fc.assert(
      fc.property(headerArb, (s) => {
        const once = normalizeHeader(s);
        expect(typeof once).toBe('string');
        expect(normalizeHeader(s)).toBe(once);
        expect(normalizeHeader(once)).toBe(once);
        expect(once).toMatch(/^(?:[\p{L}\p{N}]+(?: [\p{L}\p{N}]+)*)?$/u);
        expect(once).toBe(once.toLowerCase());
      }),
      { numRuns: RUNS },
    );
  });

  it('normalises non-string cells deterministically, idempotently and never to a blank name', async () => {
    const nonStringArb = fc.oneof(
      fc.constant(null),
      fc.constant(undefined),
      fc.integer(),
      fc.double(),
      fc.boolean(),
      validDateObjectArb,
      fc.constant(new Date(NaN)),
      fc.record({ error: fc.option(fc.string(), { nil: undefined }) }),
      fc.constant({}),
      fc.array(fc.integer(), { maxLength: 5 }),
      fc.constantFrom(Symbol('h')),
    );

    await fc.assert(
      fc.property(nonStringArb, (cell) => {
        const once = normalizeHeader(cell);
        expect(typeof once).toBe('string');
        expect(normalizeHeader(cell)).toBe(once);
        expect(normalizeHeader(once)).toBe(once);
        if (cell === null || cell === undefined) {
          expect(once).toBe('');
        } else {
          expect(once).not.toBe('');
        }
        if (typeof cell === 'boolean') expect(once).toBe(cell ? 'boolean true' : 'boolean false');
        if (typeof cell === 'number' && Number.isFinite(cell)) {
          expect(once.startsWith('number')).toBe(true);
          if (Number.isInteger(cell) && cell >= 0 && cell < 1_000_000_000) {
            expect(once).toBe(`number ${String(cell)}`);
          }
        }
      }),
      { numRuns: RUNS },
    );
  });
});

describe('parseMoneyCell properties', () => {
  const nonNegPaiseArb = fc.bigInt({ min: 0n, max: 10n ** 18n });

  it('reads plain, Western-grouped and Indian-grouped amounts into exact BigInt paise without float drift', async () => {
    await fc.assert(
      fc.property(nonNegPaiseArb, (paise) => {
        const whole = paise / 100n;
        const rem = Number(paise % 100n);
        const wholeStr = whole.toString();
        const fracSuffixes =
          rem === 0
            ? ['', '.0', '.00']
            : rem % 10 === 0
              ? [`.${pad2(rem)}`, `.${rem / 10}`]
              : [`.${pad2(rem)}`];

        for (const suffix of fracSuffixes) {
          const plain = `${wholeStr}${suffix}`;
          const western = `${groupThousands(wholeStr)}${suffix}`;
          const indian = `${groupIndian(wholeStr)}${suffix}`;

          for (const text of [plain, western, indian]) {
            const expected: ParsedMoney = { paise: paise.toString(), status: 'OK', code: null };
            expect(parseMoneyCell(text)).toEqual(expected);
            expect(rupeesToPaiseExact(text)).toBe(paise.toString());
          }

          for (const decorated of [
            `₹${plain}`,
            `₹ ${western}`,
            `Rs ${indian}`,
            `Rs. ${western}`,
            `INR ${indian}`,
            `  ${western}  `,
          ]) {
            expect(parseMoneyCell(decorated)).toEqual({
              paise: paise.toString(),
              status: 'OK',
              code: null,
            });
          }
        }
      }),
      { numRuns: RUNS },
    );
  });

  it('ignores grouping commas, spaces and single currency prefixes/suffixes regardless of placement', async () => {
    const prefixes = ['', '₹', '₹ ', 'Rs ', 'Rs. ', 'INR ', 'inr ', 'rs.'];
    const suffixes = ['', ' INR', ' rs', ' ₹', 'Rs.'];
    const caseArb = fc
      .tuple(
        fc.bigInt({ min: 0n, max: 10n ** 15n }),
        fc.array(
          fc.tuple(fc.integer({ min: 0, max: 60 }), fc.constantFrom(',', ' ', '  ', ',')),
          { maxLength: 6 },
        ),
        fc.integer({ min: 0, max: prefixes.length - 1 }),
        fc.integer({ min: 0, max: suffixes.length - 1 }),
        fc.boolean(),
        fc.boolean(),
      )
      .map(([paise, rawIns, pIdx, sIdx, includeFrac, padOuter]) => {
        const whole = paise / 100n;
        const rem = Number(paise % 100n);
        const wholeStr = whole.toString();
        const insertions = rawIns.map(([pos, token]) => ({
          pos: pos % (wholeStr.length + 1),
          token,
        }));
        const body = sprinkle(wholeStr, insertions) + (includeFrac ? `.${pad2(rem)}` : '');
        const core = `${prefixes[pIdx]!}${body}${suffixes[sIdx]!}`;
        const text = padOuter ? `  ${core}  ` : core;
        const expectedPaise = (includeFrac ? paise : whole * 100n).toString();
        return { text, expectedPaise };
      });

    await fc.assert(
      fc.property(caseArb, ({ text, expectedPaise }) => {
        const res = parseMoneyCell(text);
        expect(res).toEqual({ paise: expectedPaise, status: 'OK', code: null });
        expect(res.paise).toMatch(/^(0|[1-9]\d*)$/);
      }),
      { numRuns: RUNS },
    );
  });

  it('refuses negative, formula, over-precise and malformed text with exact codes and no value', async () => {
    const wholeDigitsArb = digitCharsArb(1, 16);
    const dec3to8Arb = digitCharsArb(3, 8);
    const lettersOnlyArb = fc
      .array(fc.constantFrom(...'abcdefgXYZ'.split('')), { minLength: 1, maxLength: 15 })
      .map((a) => a.join(''));

    const invalidCaseArb = fc.oneof(
      fc
        .tuple(wholeDigitsArb, fc.integer({ min: 0, max: 99 }), fc.constantFrom('', '₹'))
        .map(([whole, rem, cur]) => {
          const frac = `.${pad2(rem)}`;
          const text = cur === '' ? `-${whole}${frac}` : `${cur}-${whole}${frac}`;
          return { text, code: 'MONEY_NEGATIVE' };
        }),
      fc
        .tuple(wholeDigitsArb, fc.integer({ min: 0, max: 99 }))
        .map(([whole, rem]) => ({
          text: `-${groupIndian(whole)}.${pad2(rem)}`,
          code: 'MONEY_NEGATIVE',
        })),
      fc
        .oneof(
          fc.tuple(fc.constantFrom('=', '+', '@'), fc.string({ maxLength: 20 })),
          fc.tuple(
            fc.constant('-'),
            fc.constantFrom(' ', 'a', '₹', '=', '(', 'x', '+'),
            fc.string({ maxLength: 10 }),
          ),
        )
        .map((parts) => ({ text: parts.join(''), code: 'MONEY_FORMULA' })),
      fc
        .tuple(wholeDigitsArb, dec3to8Arb, fc.constantFrom('', '₹', '₹ ', 'Rs '), fc.boolean())
        .map(([whole, dec, cur, grouped]) => ({
          text: `${cur}${grouped ? groupThousands(whole) : whole}.${dec}`,
          code: 'MONEY_PRECISION',
        })),
      fc
        .oneof(
          fc.constantFrom(
            'abc',
            'NaN',
            'Infinity',
            'Infinityx',
            '1.2.3',
            '24,000.5.5',
            '12%',
            '1e5',
            ',,,',
            '₹',
          ),
          wholeDigitsArb.map((d) => `(${d})`),
          wholeDigitsArb.map((d) => `${d}%`),
          fc
            .tuple(wholeDigitsArb, wholeDigitsArb)
            .map(([a, b]) => `${a}.${b}..${b}`),
          lettersOnlyArb,
        )
        .map((text) => ({ text, code: 'MONEY_FORMAT' })),
    );

    await fc.assert(
      fc.property(invalidCaseArb, ({ text, code }) => {
        const res = parseMoneyCell(text);
        expect(res).toEqual({ paise: null, status: 'INVALID', code });
        expect(FIXED_MONEY_CODES.has(res.code ?? '')).toBe(true);
      }),
      { numRuns: RUNS },
    );

    // Signed helper contrast: rupeesToPaiseExact accepts negative decimals that parseMoneyCell refuses.
    await fc.assert(
      fc.property(digitCharsArb(1, 12), fc.integer({ min: 0, max: 99 }), (whole, rem) => {
        const text = `-${whole}.${pad2(rem)}`;
        const expectedNeg = (-(BigInt(whole) * 100n + BigInt(rem))).toString();
        expect(rupeesToPaiseExact(text)).toBe(expectedNeg);
        expect(parseMoneyCell(text)).toEqual({
          paise: null,
          status: 'INVALID',
          code: 'MONEY_NEGATIVE',
        });
      }),
      { numRuns: RUNS },
    );
  });

  it('applies exact number-cell rules and never throws with sound shape invariants on arbitrary cells', async () => {
    type Branch =
      | { kind: 'exact'; cell: unknown; expected: ParsedMoney }
      | { kind: 'shape'; cell: unknown };

    const exactNumArb: fc.Arbitrary<Branch> = fc.oneof(
      fc.integer({ min: 0, max: 1_000_000_000_000 }).map((n) => ({
        kind: 'exact' as const,
        cell: n as unknown,
        expected: { paise: (BigInt(n) * 100n).toString(), status: 'OK' as const, code: null },
      })),
      fc.integer({ min: 0, max: 100_000_000 }).map((p) => ({
        kind: 'exact' as const,
        cell: p / 100 as unknown,
        expected: { paise: String(p), status: 'OK' as const, code: null },
      })),
      fc.integer({ min: 0, max: 1_000_000 }).map((k) => ({
        kind: 'exact' as const,
        cell: (k * 0.01 + 0.003) as unknown,
        expected: { paise: null, status: 'INVALID' as const, code: 'MONEY_PRECISION' },
      })),
      fc.double({ min: -1e12, max: -0.001, noNaN: true, noDefaultInfinity: true }).map((n) => ({
        kind: 'exact' as const,
        cell: n as unknown,
        expected: { paise: null, status: 'INVALID' as const, code: 'MONEY_NEGATIVE' },
      })),
      fc
        .constantFrom(Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY)
        .map((n) => ({
          kind: 'exact' as const,
          cell: n as unknown,
          expected: { paise: null, status: 'INVALID' as const, code: 'MONEY_FORMAT' },
        })),
      fc.constant<Branch>({
        kind: 'exact',
        cell: -0,
        expected: { paise: '0', status: 'OK', code: null },
      }),
      fc
        .oneof(fc.boolean(), fc.constant({}), fc.array(fc.integer()), fc.constant(Symbol('money')))
        .map((cell) => ({
          kind: 'exact' as const,
          cell: cell as unknown,
          expected: { paise: null, status: 'INVALID' as const, code: 'MONEY_FORMAT' },
        })),
    );

    const branchArb: fc.Arbitrary<Branch> = fc.oneof(
      exactNumArb,
      fc.anything({ maxDepth: 2 }).map((cell) => ({ kind: 'shape' as const, cell })),
    );

    await fc.assert(
      fc.property(branchArb, (branch) => {
        const res = parseMoneyCell(branch.cell);
        if (branch.kind === 'exact') {
          expect(res).toEqual(branch.expected);
          return;
        }
        expect(res).toBeTypeOf('object');
        expect(Object.keys(res).sort()).toEqual(['code', 'paise', 'status']);
        expect(['OK', 'EMPTY', 'INVALID']).toContain(res.status);
        expect(res.status === 'OK').toBe(res.paise !== null);
        expect(res.code === null).toBe(res.status !== 'INVALID');
        expect(res.code === null || FIXED_MONEY_CODES.has(res.code)).toBe(true);
        if (res.paise !== null) {
          expect(res.paise).toMatch(/^\d+$/);
          expect(BigInt(res.paise) >= 0n).toBe(true);
        }
      }),
      { numRuns: RUNS },
    );
  });
});

describe('parseSpreadsheetDate properties', () => {
  it('parses canonical ISO strings (with or without time) and Date instances to exact UTC day in 1990..2040', async () => {
    const caseArb: fc.Arbitrary<{ input: unknown; expected: string }> = fc.oneof(
      validDatePartsArb(1990, 2040).map((d) => ({ input: d.iso, expected: d.iso })),
      fc
        .tuple(
          validDatePartsArb(1990, 2040),
          fc.integer({ min: 0, max: 23 }),
          fc.integer({ min: 0, max: 59 }),
          fc.integer({ min: 0, max: 59 }),
          fc.integer({ min: 0, max: 999 }),
          fc.constantFrom('T', ' '),
        )
        .map(([d, h, m, s, ms, sep]) => {
          const text =
            s === 0 && ms === 0
              ? `${d.iso}${sep}${pad2(h)}:${pad2(m)}`
              : `${d.iso}${sep}${pad2(h)}:${pad2(m)}:${pad2(s)}${ms > 0 ? `.${String(ms).padStart(3, '0')}` : ''}`;
          return { input: text, expected: d.iso };
        }),
      validDatePartsArb(1990, 2040).map((d) => ({ input: `  ${d.iso}  `, expected: d.iso })),
      fc
        .tuple(
          validDatePartsArb(1990, 2040),
          fc.integer({ min: 0, max: 23 }),
          fc.integer({ min: 0, max: 59 }),
        )
        .map(([d, h, m]) => ({
          input: new Date(Date.UTC(d.year, d.month - 1, d.day, h, m)) as unknown,
          expected: d.iso,
        })),
      fc
        .constantFrom('1900-01-01', '2100-12-31')
        .map((isoText) => ({ input: isoText, expected: isoText })),
    );

    await fc.assert(
      fc.property(caseArb, ({ input, expected }) => {
        expect(parseSpreadsheetDate(input)).toEqual({ value: expected, status: 'OK', code: null });
      }),
      { numRuns: RUNS },
    );

    await fc.assert(
      fc.property(
        fc.constantFrom('1899-12-31', '2101-01-01', '1899-02-28', '2101-06-15'),
        (text) => {
          expect(parseSpreadsheetDate(text)).toEqual({
            value: null,
            status: 'INVALID',
            code: 'DATE_IMPOSSIBLE',
          });
        },
      ),
      { numRuns: RUNS },
    );
  });

  it('accepts 29 February iff Gregorian leap year and refuses impossible calendar dates and times', async () => {
    type Case =
      | { kind: 'leapday'; year: number }
      | { kind: 'badDay'; year: number; month: number; badDay: number }
      | { kind: 'badMonth'; year: number; month: number }
      | { kind: 'badTime'; iso: string }
      | { kind: 'explicit'; text: string };

    const leapCaseArb: fc.Arbitrary<Case> = fc.oneof(
      fc.integer({ min: 1900, max: 2100 }).map((year) => ({ kind: 'leapday' as const, year })),
      fc
        .tuple(fc.integer({ min: 1990, max: 2040 }), fc.integer({ min: 1, max: 12 }))
        .map(([year, month]) => ({
          kind: 'badDay' as const,
          year,
          month,
          badDay: independentDaysInMonth(year, month) + 1,
        })),
      fc
        .tuple(fc.integer({ min: 1990, max: 2040 }), fc.constantFrom(0, 13))
        .map(([year, month]) => ({ kind: 'badMonth' as const, year, month })),
      validDatePartsArb(1990, 2040).map((d) => ({ kind: 'badTime' as const, iso: d.iso })),
      fc
        .constantFrom('2025-02-29', '2026-02-30', '2026-04-31', '1900-02-29', '2100-02-29')
        .map((text) => ({ kind: 'explicit' as const, text })),
    );

    await fc.assert(
      fc.property(leapCaseArb, (c) => {
        const impossible = { value: null, status: 'INVALID', code: 'DATE_IMPOSSIBLE' };
        if (c.kind === 'leapday') {
          const text = isoOf(c.year, 2, 29);
          if (isLeapYear(c.year)) {
            expect(parseSpreadsheetDate(text)).toEqual({ value: text, status: 'OK', code: null });
          } else {
            expect(parseSpreadsheetDate(text)).toEqual(impossible);
          }
          return;
        }
        if (c.kind === 'badDay') {
          expect(parseSpreadsheetDate(isoOf(c.year, c.month, c.badDay))).toEqual(impossible);
          expect(parseSpreadsheetDate(isoOf(c.year, c.month, 0))).toEqual(impossible);
          return;
        }
        if (c.kind === 'badMonth') {
          expect(parseSpreadsheetDate(isoOf(c.year, c.month, 10))).toEqual(impossible);
          return;
        }
        if (c.kind === 'badTime') {
          for (const t of ['24:00', '12:60', '12:00:60']) {
            expect(parseSpreadsheetDate(`${c.iso}T${t}`)).toEqual(impossible);
          }
          return;
        }
        expect(parseSpreadsheetDate(c.text)).toEqual(impossible);
      }),
      { numRuns: RUNS },
    );
  });

  it('follows the exact ambiguity and DAY_FIRST/MONTH_FIRST decision table for numeric dates', async () => {
    const numericArb = fc.tuple(
      fc.integer({ min: 1, max: 31 }),
      fc.integer({ min: 1, max: 31 }),
      fc.integer({ min: 1990, max: 2040 }),
      fc.constantFrom('/', '-', '.'),
      fc.boolean(),
      fc.oneof(
        fc.constant(undefined),
        fc.constant('DAY_FIRST' as DateOrder),
        fc.constant('MONTH_FIRST' as DateOrder),
      ),
    );

    await fc.assert(
      fc.property(numericArb, ([first, second, year, sep, padded, orderOpt]) => {
        const fStr = padded ? String(first).padStart(2, '0') : String(first);
        const sStr = padded ? String(second).padStart(2, '0') : String(second);
        const text = `${fStr}${sep}${sStr}${sep}${year}`;
        const effectiveOrder: DateOrder = orderOpt === 'MONTH_FIRST' ? 'MONTH_FIRST' : 'DAY_FIRST';
        const options = orderOpt === undefined ? undefined : { order: orderOpt };

        const firstCouldBeMonth = first >= 1 && first <= 12;
        const secondCouldBeMonth = second >= 1 && second <= 12;
        let expected: ParsedDate;

        if (firstCouldBeMonth && secondCouldBeMonth) {
          if (first === second) {
            expected = isRealCalendarDate(year, first, first)
              ? { value: isoOf(year, first, first), status: 'OK', code: null }
              : { value: null, status: 'INVALID', code: 'DATE_IMPOSSIBLE' };
          } else {
            const chosen =
              effectiveOrder === 'MONTH_FIRST'
                ? { day: second, month: first }
                : { day: first, month: second };
            expected = isRealCalendarDate(year, chosen.month, chosen.day)
              ? {
                  value: isoOf(year, chosen.month, chosen.day),
                  status: 'AMBIGUOUS',
                  code: 'DATE_AMBIGUOUS',
                }
              : { value: null, status: 'INVALID', code: 'DATE_IMPOSSIBLE' };
          }
        } else {
          const only = firstCouldBeMonth
            ? { day: second, month: first }
            : { day: first, month: second };
          expected =
            isRealCalendarDate(year, only.month, only.day) && year >= 1900 && year <= 2100
              ? { value: isoOf(year, only.month, only.day), status: 'OK', code: null }
              : { value: null, status: 'INVALID', code: 'DATE_IMPOSSIBLE' };
        }

        expect(parseSpreadsheetDate(text, options)).toEqual(expected);
      }),
      { numRuns: RUNS },
    );
  });

  it('converts Excel serial numbers by exact UTC day offset, never reads bare years as dates', async () => {
    const MS_PER_DAY = 86_400_000;
    const EXCEL_EPOCH_MS = Date.UTC(1899, 11, 30);

    type SerialInput = number | { text: string; padded: string };
    const serialArb: fc.Arbitrary<SerialInput> = fc.oneof(
      fc.integer({ min: 1, max: 100_000 }),
      fc.integer({ min: 1, max: 2_958_464 }).map((n) => n + 0.5),
      fc.constantFrom(1, 2, 59, 60, 61, 1899, 1900, 1950, 2024, 2100, 2101, 45292, 45000, 2_958_465),
      fc.constantFrom(
        0,
        -1,
        -500,
        2_958_466,
        4_000_000,
        Number.NaN,
        Number.POSITIVE_INFINITY,
        Number.NEGATIVE_INFINITY,
      ),
      fc.integer({ min: 1900, max: 2100 }).map((year) => ({
        text: String(year),
        padded: ` ${year} `,
      })),
    );

    await fc.assert(
      fc.property(serialArb, (input) => {
        if (typeof input !== 'number') {
          const expected = { value: null, status: 'INVALID', code: 'DATE_YEAR_ONLY' } as const;
          expect(parseSpreadsheetDate(input.text)).toEqual(expected);
          expect(parseSpreadsheetDate(input.padded)).toEqual(expected);
          expect(parseSpreadsheetDate(Number(input.text))).toEqual(expected);
          return;
        }

        const serial = input;
        let expected: ParsedDate;
        if (!Number.isFinite(serial)) {
          expected = { value: null, status: 'INVALID', code: 'DATE_UNPARSEABLE' };
        } else if (serial >= 1900 && serial <= 2100) {
          expected = { value: null, status: 'INVALID', code: 'DATE_YEAR_ONLY' };
        } else if (serial < 1 || serial > 2_958_465) {
          expected = { value: null, status: 'INVALID', code: 'DATE_UNPARSEABLE' };
        } else {
          const dt = new Date(EXCEL_EPOCH_MS + Math.floor(serial) * MS_PER_DAY);
          const y = dt.getUTCFullYear();
          const m = dt.getUTCMonth() + 1;
          const d = dt.getUTCDate();
          if (y < 1900 || y > 2100) {
            expected = { value: null, status: 'INVALID', code: 'DATE_IMPOSSIBLE' };
          } else {
            expected = { value: isoOf(y, m, d), status: 'OK', code: null };
          }
        }
        expect(parseSpreadsheetDate(serial)).toEqual(expected);
      }),
      { numRuns: RUNS },
    );
  });

  it('never throws on arbitrary cells, uses only fixed codes, and upholds status/value invariants', async () => {
    const inputArb = fc.oneof(
      fc.anything({ maxDepth: 2 }),
      fc.string({ maxLength: 40 }),
      fc.constantFrom(...DATE_PLACEHOLDERS),
      digitCharsArb(1, 3).map((d) => `${d}24`),
    );

    await fc.assert(
      fc.property(inputArb, (cell) => {
        const res = parseSpreadsheetDate(cell);
        expect(Object.keys(res).sort()).toEqual(['code', 'status', 'value']);
        expect(['OK', 'EMPTY', 'AMBIGUOUS', 'INVALID']).toContain(res.status);
        expect(res.status === 'OK' || res.status === 'AMBIGUOUS').toBe(res.value !== null);
        expect(res.code === null || FIXED_DATE_CODES.has(res.code)).toBe(true);

        if (res.status === 'OK') expect(res.code).toBeNull();
        if (res.status === 'AMBIGUOUS') expect(res.code).toBe('DATE_AMBIGUOUS');
        if (res.status === 'INVALID') expect(res.code).not.toBeNull();

        if (res.value !== null) {
          expect(res.value).toMatch(/^\d{4}-\d{2}-\d{2}$/);
          const y = Number(res.value.slice(0, 4));
          const m = Number(res.value.slice(5, 7));
          const d = Number(res.value.slice(8, 10));
          expect(y).toBeGreaterThanOrEqual(1900);
          expect(y).toBeLessThanOrEqual(2100);
          expect(isRealCalendarDate(y, m, d)).toBe(true);
        }

        if (cell === null || cell === undefined) {
          expect(res).toEqual({ value: null, status: 'EMPTY', code: null });
        } else if (typeof cell === 'string' && cell.trim() === '') {
          expect(res).toEqual({ value: null, status: 'EMPTY', code: null });
        } else if (typeof cell === 'string' && DATE_PLACEHOLDERS.has(cell.trim().toLowerCase())) {
          expect(res).toEqual({ value: null, status: 'EMPTY', code: 'DATE_PLACEHOLDER' });
        } else if (
          typeof cell === 'boolean' ||
          (typeof cell === 'object' && !(cell instanceof Date)) ||
          typeof cell === 'bigint' ||
          typeof cell === 'symbol'
        ) {
          expect(res).toEqual({ value: null, status: 'INVALID', code: 'DATE_UNPARSEABLE' });
        }
      }),
      { numRuns: RUNS },
    );
  });
});

describe('parseIdentifier properties', () => {
  type ValidIdCase = { kind: IdentifierKind; cell: string; expectedValue: string };

  const bankDigitsArb = fc
    .tuple(
      fc.integer({ min: 6, max: 25 }),
      fc.array(fc.integer({ min: 0, max: 9 }), { minLength: 25, maxLength: 25 }),
    )
    .map(([len, arr]) => arr.slice(0, len).join(''))
    .filter((s) => s !== '0000000000');

  const pfBaseArb = fc
    .integer({ min: 5, max: 30 })
    .chain((len) => alnumArb(len))
    .filter((s) => s !== '0000000000');

  const validIdArb: fc.Arbitrary<ValidIdCase> = fc.oneof(
    fc
      .tuple(
        digitsOfExactLengthArb(12),
        fc.array(fc.tuple(fc.integer({ min: 0, max: 12 }), fc.constantFrom(' ', '-')), {
          maxLength: 4,
        }),
      )
      .map(([digits, ins]) => ({
        kind: 'AADHAAR' as const,
        cell: sprinkle(
          digits,
          ins.map(([pos, token]) => ({ pos, token })),
        ),
        expectedValue: digits,
      })),
    fc
      .tuple(
        lettersArb(5),
        digitsOfExactLengthArb(4),
        lettersArb(1),
        fc.integer({ min: 0, max: 100 }),
        fc.array(fc.integer({ min: 0, max: 10 }), { maxLength: 3 }),
      )
      .map(([l5, d4, l1, seed, posList]) => {
        const base = `${l5}${d4}${l1}`;
        const mixed = toMixedCase(base, seed);
        return {
          kind: 'PAN' as const,
          cell: sprinkle(
            mixed,
            posList.map((p) => ({ pos: p % 11, token: ' ' })),
          ),
          expectedValue: base,
        };
      }),
    fc
      .tuple(digitsOfExactLengthArb(12), fc.array(fc.integer({ min: 0, max: 12 }), { maxLength: 3 }))
      .map(([digits, posList]) => ({
        kind: 'UAN' as const,
        cell: sprinkle(
          digits,
          posList.map((p) => ({ pos: p % 13, token: ' ' })),
        ),
        expectedValue: digits,
      })),
    fc
      .tuple(digitsOfExactLengthArb(10), fc.array(fc.integer({ min: 0, max: 10 }), { maxLength: 3 }))
      .map(([digits, posList]) => ({
        kind: 'ESIC' as const,
        cell: sprinkle(
          digits,
          posList.map((p) => ({ pos: p % 11, token: ' ' })),
        ),
        expectedValue: digits,
      })),
    fc
      .tuple(
        fc.integer({ min: 6, max: 9 }),
        digitsOfExactLengthArb(9),
        fc.constantFrom('', '+91', '0'),
        fc.constantFrom('', ' ', '-'),
        fc.array(fc.integer({ min: 0, max: 10 }), { maxLength: 3 }),
      )
      .map(([first, rest9, prefix, sep, posList]) => {
        const base = `${first}${rest9}`;
        const body = sprinkle(
          base,
          posList.map((p) => ({ pos: p % 11, token: ' ' })),
        );
        return { kind: 'MOBILE' as const, cell: `${prefix}${sep}${body}`, expectedValue: base };
      }),
    fc
      .tuple(
        lettersArb(4),
        alnumArb(6),
        fc.integer({ min: 0, max: 100 }),
        fc.array(fc.integer({ min: 0, max: 11 }), { maxLength: 3 }),
      )
      .map(([l4, a6, seed, posList]) => {
        const base = `${l4}0${a6}`;
        const mixed = toMixedCase(base, seed);
        return {
          kind: 'IFSC' as const,
          cell: sprinkle(
            mixed,
            posList.map((p) => ({ pos: p % 12, token: ' ' })),
          ),
          expectedValue: base,
        };
      }),
    fc
      .tuple(
        bankDigitsArb,
        fc.array(fc.integer({ min: 0, max: 26 }), { maxLength: 4 }),
        fc.constantFrom(' ', '-'),
      )
      .map(([digits, posList, tok]) => ({
        kind: 'BANK_ACCOUNT' as const,
        cell: sprinkle(
          digits,
          posList.map((p) => ({ pos: p % (digits.length + 1), token: tok })),
        ),
        expectedValue: digits,
      })),
    fc
      .tuple(pfBaseArb, fc.integer({ min: 0, max: 100 }), fc.array(fc.integer({ min: 0, max: 30 }), { maxLength: 4 }))
      .map(([baseRaw, seed, posList]) => ({
        kind: 'PF_ACCOUNT' as const,
        cell: sprinkle(
          toMixedCase(baseRaw, seed),
          posList.map((p) => ({ pos: p % (baseRaw.length + 1), token: ' ' })),
        ),
        expectedValue: baseRaw,
      })),
  );

  it('accepts valid-format identifiers per kind and returns exact normalized values', async () => {
    await fc.assert(
      fc.property(validIdArb, ({ kind, cell, expectedValue }) => {
        const res = parseIdentifier(kind, cell);
        expect(res).toEqual({ value: expectedValue, status: 'OK', code: null });
      }),
      { numRuns: RUNS },
    );
  });

  it('refuses length/shape mutations, malformed prefixes and non-text cells with exact codes', async () => {
    type MutCase = { kind: IdentifierKind; cell: unknown; expected: ParsedIdentifier };
    const invalid = (code: string): ParsedIdentifier => ({
      value: null,
      status: 'INVALID',
      code,
    });

    const nonTextCellArb = fc.oneof(
      fc.boolean(),
      fc.constant({}),
      fc.constant([]),
      fc.constant(new Date(0)),
      fc.bigInt(),
      fc.constant(Symbol('id')),
    );

    const mutArb: fc.Arbitrary<MutCase> = fc.oneof(
      digitsOfExactLengthArb(11).map((d) => ({
        kind: 'AADHAAR' as const,
        cell: d,
        expected: invalid('AADHAAR_LENGTH'),
      })),
      fc
        .tuple(digitsOfExactLengthArb(12), fc.integer({ min: 0, max: 11 }))
        .map(([d, pos]) => ({
          kind: 'AADHAAR' as const,
          cell: d.slice(0, pos) + 'A' + d.slice(pos + 1),
          expected: invalid('AADHAAR_FORMAT'),
        })),
      digitsOfExactLengthArb(13).map((d) => ({
        kind: 'AADHAAR' as const,
        cell: d,
        expected: invalid('AADHAAR_FORMAT'),
      })),

      fc
        .tuple(lettersArb(4), digitsOfExactLengthArb(4), lettersArb(1))
        .map(([l, d, l1]) => ({
          kind: 'PAN' as const,
          cell: `${l}${d}${l1}`,
          expected: invalid('PAN_FORMAT'),
        })),
      fc
        .tuple(lettersArb(5), digitsOfExactLengthArb(5), lettersArb(1))
        .map(([l, d, l1]) => ({
          kind: 'PAN' as const,
          cell: `${l}${d}${l1}`,
          expected: invalid('PAN_FORMAT'),
        })),
      fc
        .tuple(lettersArb(5), digitsOfExactLengthArb(4), lettersArb(1))
        .map(([l, d, l1]) => ({
          kind: 'PAN' as const,
          cell: `${l}-${d}${l1}`,
          expected: invalid('PAN_FORMAT'),
        })),

      fc.oneof(digitsOfExactLengthArb(11), digitsOfExactLengthArb(13)).map((d) => ({
        kind: 'UAN' as const,
        cell: d,
        expected: invalid('UAN_FORMAT'),
      })),
      fc.oneof(digitsOfExactLengthArb(9), digitsOfExactLengthArb(11)).map((d) => ({
        kind: 'ESIC' as const,
        cell: d,
        expected: invalid('ESIC_FORMAT'),
      })),

      fc
        .tuple(fc.integer({ min: 1, max: 5 }), digitsOfExactLengthArb(9))
        .map(([lead, rest]) => ({
          kind: 'MOBILE' as const,
          cell: `${lead}${rest}`,
          expected: invalid('MOBILE_FORMAT'),
        })),
      fc
        .tuple(fc.integer({ min: 1, max: 9 }), digitCharsArb(8, 8))
        .map(([second, rest]) => ({
          kind: 'MOBILE' as const,
          cell: `0${second}${rest}`,
          expected: invalid('MOBILE_FORMAT'),
        })),
      fc
        .tuple(fc.integer({ min: 6, max: 9 }), digitsOfExactLengthArb(9))
        .map(([lead, rest]) => ({
          kind: 'MOBILE' as const,
          cell: `00${lead}${rest}`,
          expected: invalid('MOBILE_FORMAT'),
        })),
      fc
        .oneof(digitsOfExactLengthArb(9), digitsOfExactLengthArb(11))
        .map((d) => ({
          kind: 'MOBILE' as const,
          cell: `+91${d}`,
          expected: invalid('MOBILE_FORMAT'),
        })),

      fc
        .tuple(lettersArb(4), fc.constantFrom('1', '2', '9', 'A', 'Z'), alnumArb(6))
        .map(([l4, fifth, a6]) => ({
          kind: 'IFSC' as const,
          cell: `${l4}${fifth}${a6}`,
          expected: invalid('IFSC_FORMAT'),
        })),
      fc
        .oneof(
          fc.tuple(lettersArb(4), alnumArb(6)).map(([a, b]) => `${a}${b}`),
          fc.tuple(lettersArb(4), alnumArb(8)).map(([a, b]) => `${a}${b}`),
        )
        .map((s) => ({ kind: 'IFSC' as const, cell: s, expected: invalid('IFSC_FORMAT') })),
      fc
        .tuple(lettersArb(4), alnumArb(6))
        .map(([l4, a6]) => ({
          kind: 'IFSC' as const,
          cell: `${l4}-0${a6}`,
          expected: invalid('IFSC_FORMAT'),
        })),

      digitCharsArb(5, 5).map((d) => ({
        kind: 'BANK_ACCOUNT' as const,
        cell: d,
        expected: invalid('BANK_ACCOUNT_FORMAT'),
      })),
      digitsOfExactLengthArb(26).map((d) => ({
        kind: 'BANK_ACCOUNT' as const,
        cell: d,
        expected: invalid('BANK_ACCOUNT_FORMAT'),
      })),

      fc
        .tuple(fc.constantFrom<IdentifierKind>(...ALL_IDENTIFIER_KINDS), nonTextCellArb)
        .map(([kind, cell]) => ({
          kind,
          cell: cell as unknown,
          expected: invalid('IDENTIFIER_NOT_TEXT'),
        })),

      fc
        .tuple(
          fc.constantFrom<IdentifierKind>(...ALL_IDENTIFIER_KINDS),
          fc.constantFrom(Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY),
        )
        .map(([kind, cell]) => ({
          kind,
          cell: cell as unknown,
          expected: { value: null, status: 'EMPTY' as const, code: null },
        })),
      fc
        .tuple(fc.constantFrom<IdentifierKind>(...ALL_IDENTIFIER_KINDS), fc.constantFrom(0, -0))
        .map(([kind, cell]) => ({
          kind,
          cell: cell as unknown,
          expected: {
            value: null,
            status: 'PLACEHOLDER' as const,
            code: 'IDENTIFIER_PLACEHOLDER',
          },
        })),
      fc
        .constantFrom<IdentifierKind>('AADHAAR', 'UAN', 'ESIC', 'MOBILE', 'BANK_ACCOUNT')
        .map((kind) => ({
          kind,
          cell: 123_456_789_012.5 as unknown,
          expected: invalid('IDENTIFIER_NOT_TEXT'),
        })),
    );

    await fc.assert(
      fc.property(mutArb, ({ kind, cell, expected }) => {
        expect(parseIdentifier(kind, cell)).toEqual(expected);
      }),
      { numRuns: RUNS },
    );
  });

  it('never throws on arbitrary cells or kinds, never leaks text in codes, and upholds shape invariants', async () => {
    const arb = fc.tuple(
      fc.constantFrom<IdentifierKind>(...ALL_IDENTIFIER_KINDS),
      fc.oneof(
        fc.anything({ maxDepth: 2 }),
        fc.string({ maxLength: 40 }),
        fc.constantFrom('0', '00', '0000000000', '  #N/A  ', 'No ESIC', '', '   ', '-', 'none'),
      ),
    );

    await fc.assert(
      fc.property(arb, ([kind, cell]) => {
        const res = parseIdentifier(kind, cell);
        expect(Object.keys(res).sort()).toEqual(['code', 'status', 'value']);
        expect(['OK', 'EMPTY', 'PLACEHOLDER', 'INVALID']).toContain(res.status);
        expect(res.status === 'OK').toBe(res.value !== null);
        expect(res.code === null).toBe(res.status === 'OK' || res.status === 'EMPTY');
        expect(res.code === null || FIXED_IDENTIFIER_CODES.has(res.code)).toBe(true);

        if (res.value !== null) {
          expect(res.value.length).toBeGreaterThan(0);
          expect(res.value).toMatch(/^\S+$/);
        }

        if (cell === null || cell === undefined || (typeof cell === 'string' && cell.trim() === '')) {
          expect(res).toEqual({ value: null, status: 'EMPTY', code: null });
        } else if (
          typeof cell === 'string' &&
          IDENTIFIER_PLACEHOLDERS.has(cell.trim().toLowerCase())
        ) {
          expect(res).toEqual({
            value: null,
            status: 'PLACEHOLDER',
            code: 'IDENTIFIER_PLACEHOLDER',
          });
        }
      }),
      { numRuns: RUNS },
    );
  });
});
