/**
 * Property-based tests for pure validation / DTO / money helpers.
 *
 * Everything here is in-memory and synthetic: no database, no HTTP, no
 * environment reads. Grounded in the actual source of:
 *   - apps/api/src/common/validation.ts
 *   - apps/api/src/payroll/payroll-policy.ts (readPolicyPatch)
 *   - packages/money/src/index.ts
 */
import { describe, expect, it } from 'vitest';
import * as fc from 'fast-check';
import { BadRequestException } from '@nestjs/common';
import {
  ValidationError,
  isDateString,
  isUuid,
  requireDate,
  requireObject,
  requireUuidArray,
} from '../src/common/validation.js';
import { readPolicyPatch } from '../src/payroll/payroll-policy.js';
import { Decimal, MoneyError, div, mulRate, paise, rupeesToPaise, sum } from '@hrms/money';

/** Keys accepted by readPolicyPatch (mirrors KNOWN_KEYS in payroll-policy.ts). */
const KNOWN_POLICY_KEYS = new Set([
  'lopModel',
  'lopDivisor',
  'otDivisorDays',
  'otHoursPerDay',
  'otMultiplier',
  'wageFloorEnabled',
  'gratuityProvisionRate',
  'bonusProvisionRate',
  'minimumNetPaise',
  'esiWageComponents',
  'roundingReconciliation',
  'requireLockedAttendance',
  'periodCredit',
  'esiAutoApplicability',
  'esiApplicabilityComponents',
  'esiLimitCrossingAction',
  'incentiveGrossUpRate',
  'incentiveGrossUpCodes',
]);

const UUID_SHAPE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** Calendar oracle: number of days in a proleptic Gregorian month. */
function daysInMonth(year: number, month: number): number {
  const leap = (year % 4 === 0 && year % 100 !== 0) || year % 400 === 0;
  const days = [31, leap ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];
  return days[month - 1]!;
}

describe('validation: isUuid / requireUuidArray', () => {
  it('accepts every generated UUID (lowercase and uppercase), matching the hex shape', async () => {
    await fc.assert(
      fc.property(fc.uuid(), (u) => {
        expect(isUuid(u)).toBe(true);
        expect(UUID_SHAPE.test(u)).toBe(true);
        // Source regex is /i: uppercase hex is accepted and returned unchanged.
        expect(isUuid(u.toUpperCase())).toBe(true);
        expect(requireUuidArray([u], 'ids')).toEqual([u]);
        expect(requireUuidArray([u.toUpperCase()], 'ids')).toEqual([u.toUpperCase()]);
      }),
      { numRuns: 500 },
    );
  });

  it('rejects guaranteed-invalid UUID mutations with ValidationError', async () => {
    await fc.assert(
      fc.property(fc.uuid(), fc.integer({ min: 0, max: 35 }), (u, pos) => {
        const hexPositions = [...u.matchAll(/[0-9a-f]/g)].map((m) => m.index!);
        const hexPos = hexPositions[0]!;
        const bad = [
          u.replace('-', ''), // missing hyphen (35 chars)
          u.slice(0, hexPos) + 'g' + u.slice(hexPos + 1), // non-hex digit
          u.slice(0, hexPos) + 'z' + u.slice(hexPos + 1), // non-hex letter
          u.slice(0, -1), // truncated
          u + ' ', // trailing space
          ' ' + u, // leading space
          u + '0', // appended hex char
          u.slice(0, pos) + '-' + u.slice(pos), // extra hyphen (except maybe weird: still length 37)
        ];
        for (const candidate of bad) {
          expect(isUuid(candidate)).toBe(false);
          try {
            requireUuidArray([candidate], 'ids');
            expect.fail(`expected ValidationError for ${JSON.stringify(candidate)}`);
          } catch (err) {
            expect(err).toBeInstanceOf(ValidationError);
          }
        }
      }),
      { numRuns: 300 },
    );
  });

  it('isUuid agrees with the hex-shape oracle for arbitrary strings and never accepts non-strings', async () => {
    await fc.assert(
      fc.property(fc.string(), (s) => {
        expect(isUuid(s)).toBe(UUID_SHAPE.test(s));
      }),
      { numRuns: 400 },
    );
    await fc.assert(
      fc.property(
        fc.oneof(
          fc.constant(null),
          fc.constant(undefined),
          fc.integer(),
          fc.double(),
          fc.boolean(),
          fc.array(fc.string()),
          fc.record({ id: fc.string() }),
        ),
        (value) => {
          expect(isUuid(value)).toBe(false);
        },
      ),
      { numRuns: 300 },
    );
  });

  it('requireUuidArray accepts non-empty UUID arrays, returns the same array, and rejects bad inputs with ValidationError', async () => {
    await fc.assert(
      fc.property(fc.array(fc.uuid(), { minLength: 1, maxLength: 25 }), (ids) => {
        const out = requireUuidArray(ids, 'ids');
        expect(out).toBe(ids);
        expect(out).toEqual(ids);
      }),
      { numRuns: 300 },
    );

    // Empty and oversized arrays, and non-array values, are ValidationError.
    const oneUuid = '00000000-0000-4000-8000-000000000000';
    const emptyOrOversized: unknown[] = [
      [],
      null,
      undefined,
      'not-an-array',
      42,
      { 0: oneUuid },
      Array.from({ length: 5001 }, () => oneUuid),
    ];
    // Boundary: exactly 5000 valid entries is the maximum accepted.
    expect(requireUuidArray(Array.from({ length: 5000 }, () => oneUuid), 'ids')).toHaveLength(5000);
    for (const value of emptyOrOversized) {
      try {
        requireUuidArray(value, 'ids');
        expect.fail(`expected ValidationError for value of length ${(value as unknown[])?.length}`);
      } catch (err) {
        expect(err).toBeInstanceOf(ValidationError);
      }
    }

    await fc.assert(
      fc.property(
        fc.array(fc.uuid(), { minLength: 0, maxLength: 5 }),
        fc.oneof(fc.constant(null), fc.integer(), fc.constant('bad'), fc.constant({})),
        (validIds, badEntry) => {
          try {
            requireUuidArray([...validIds, badEntry], 'ids');
            expect.fail('expected ValidationError for bad array entry');
          } catch (err) {
            expect(err).toBeInstanceOf(ValidationError);
          }
        },
      ),
      { numRuns: 250 },
    );
  });
});

describe('validation: isDateString / requireDate / requireObject', () => {
  it('isDateString is calendar-validating: matches leap-year / month-length oracle exactly', async () => {
    const ymd = fc
      .tuple(
        fc.integer({ min: 1900, max: 2100 }),
        fc.integer({ min: 1, max: 12 }),
        fc.integer({ min: 1, max: 31 }),
      )
      .map(([y, m, d]) => ({
        text: `${String(y).padStart(4, '0')}-${String(m).padStart(2, '0')}-${String(d).padStart(2, '0')}`,
        valid: d <= daysInMonth(y, m),
      }));
    await fc.assert(
      fc.property(ymd, ({ text, valid }) => {
        expect(isDateString(text)).toBe(valid);
        if (valid) {
          expect(requireDate(text, 'onDate')).toBe(text);
        } else {
          try {
            requireDate(text, 'onDate');
            expect.fail(`expected ValidationError for ${text}`);
          } catch (err) {
            expect(err).toBeInstanceOf(ValidationError);
          }
        }
      }),
      { numRuns: 400 },
    );
    // Known boundary cases.
    expect(isDateString('2024-02-29')).toBe(true);
    expect(isDateString('2025-02-29')).toBe(false);
    expect(isDateString('2026-02-30')).toBe(false);
    expect(isDateString('2000-02-29')).toBe(true);
    expect(isDateString('1900-02-29')).toBe(false);
  });

  it('isDateString never throws on arbitrary strings and requires exact YYYY-MM-DD shape', async () => {
    const DATE_SHAPE = /^\d{4}-\d{2}-\d{2}$/;
    await fc.assert(
      fc.property(fc.string(), (s) => {
        expect(() => isDateString(s)).not.toThrow();
        if (!DATE_SHAPE.test(s)) {
          expect(isDateString(s)).toBe(false);
        }
        expect(typeof isDateString(s)).toBe('boolean');
      }),
      { numRuns: 400 },
    );

    // Shape-valid but calendar-invalid dates and mangled variants are rejected.
    const invalidDates = [
      '2025-02-29',
      '2026-02-30',
      '2026-13-01',
      '2026-00-10',
      '2026-04-31',
      '2026-1-1',
      '26-01-01',
      '2026-01-01T00:00:00Z',
      '2026-01-01 ',
      ' 2026-01-01',
      '',
    ];
    for (const s of invalidDates) {
      expect(isDateString(s)).toBe(false);
      expect(() => requireDate(s, 'onDate')).toThrow(ValidationError);
    }
  });

  it('requireObject accepts only non-null non-array objects and returns the same reference', async () => {
    await fc.assert(
      fc.property(fc.dictionary(fc.string({ maxLength: 8 }), fc.jsonValue()), (obj) => {
        const out = requireObject(obj, 'payload');
        expect(out).toBe(obj);
      }),
      { numRuns: 250 },
    );
    const rejected: unknown[] = [null, undefined, [], [1], 'str', 1, true, 0n];
    for (const value of rejected) {
      try {
        requireObject(value, 'payload');
        expect.fail('expected ValidationError');
      } catch (err) {
        expect(err).toBeInstanceOf(ValidationError);
      }
    }
  });
});

describe('@hrms/money pure functions', () => {
  it('paise accepts bigint / safe integer / integer string and rejects the rest with MoneyError', async () => {
    await fc.assert(
      fc.property(
        fc.bigInt({ min: -1000000000000000000000000000000n, max: 1000000000000000000000000000000n }),
        fc.integer({ min: -1_000_000, max: 1_000_000 }),
        (big, num) => {
          expect(paise(big)).toBe(big);
          expect(paise(num)).toBe(BigInt(num));
          expect(paise(` ${num.toString()} `)).toBe(BigInt(num));
          expect(paise(num.toString())).toBe(BigInt(num));
        },
      ),
      { numRuns: 300 },
    );
    await fc.assert(
      fc.property(fc.double({ min: -1e9, max: 1e9, noNaN: false }), (n) => {
        if (!Number.isSafeInteger(n)) {
          expect(() => paise(n)).toThrow(MoneyError);
        } else {
          expect(paise(n)).toBe(BigInt(n));
        }
      }),
      { numRuns: 300 },
    );
    await fc.assert(
      fc.property(
        fc.string().filter((s) => !/^-?\d+$/.test(s.trim())),
        (s) => {
          expect(() => paise(s)).toThrow(MoneyError);
        },
      ),
      { numRuns: 250 },
    );
  });

  it('rupeesToPaise is exact for rupee strings with 0-2 decimals, with or without decorations', async () => {
    await fc.assert(
      fc.property(
        fc.integer({ min: 0, max: 10_000_000 }),
        fc.integer({ min: 0, max: 99 }),
        fc.boolean(),
        (rupees, frac, withDecimals) => {
          const text = withDecimals ? `${rupees}.${frac.toString().padStart(2, '0')}` : `${rupees}`;
          const expected = BigInt(rupees) * 100n + (withDecimals ? BigInt(frac) : 0n);
          expect(rupeesToPaise(text)).toBe(expected);
          expect(rupeesToPaise(`₹${text}`)).toBe(expected);
          // Indian-grouped form: only digits and grouping separators differ.
          const grouped = rupees.toLocaleString('en-IN');
          expect(rupeesToPaise(grouped)).toBe(BigInt(rupees) * 100n);
        },
      ),
      { numRuns: 400 },
    );
    for (const bad of ['', '12.345', 'abc', '12.3.4', '1e3', '--1']) {
      expect(() => rupeesToPaise(bad)).toThrow(MoneyError);
    }
  });

  it('sum equals the bigint reduce oracle, is order-independent, and never mutates its input', async () => {
    await fc.assert(
      fc.property(
        fc.array(fc.bigInt({ min: -1000000000000000000n, max: 1000000000000000000n }), { maxLength: 50 }),
        (raw) => {
          const values = raw.map((n) => paise(n));
          const snapshot = values.slice();
          const total = sum(values);
          expect(total).toBe(raw.reduce((acc, n) => acc + n, 0n));
          expect(values).toEqual(snapshot);
          expect(values.length).toBe(snapshot.length);
          expect(sum([...values].reverse())).toBe(total);
          expect(sum([])).toBe(0n);
        },
      ),
      { numRuns: 400 },
    );
  });

  it('div refuses a zero divisor and rejects JS number divisors', async () => {
    await fc.assert(
      fc.property(
        fc.bigInt({ min: -1000000000000000n, max: 1000000000000000n }),
        (raw) => {
          const amount = paise(raw);
          expect(() => div(amount, '0')).toThrow(MoneyError);
          expect(() => div(amount, new Decimal(0))).toThrow(MoneyError);
          expect(() => div(amount, '0.000')).toThrow(MoneyError);
          // @ts-expect-error — runtime guard rejects a JS number rate/divisor.
          expect(() => div(amount, 2)).toThrow(MoneyError);
        },
      ),
      { numRuns: 250 },
    );
    await fc.assert(
      fc.property(
        fc.bigInt({ min: -1000000000000n, max: 1000000000000n }),
        fc.integer({ min: 1, max: 10_000 }),
        (raw, divisor) => {
          const result = div(paise(raw), divisor.toString());
          expect(result).toBeInstanceOf(Decimal);
          // Decimal precision is 50 significant digits: the round-trip is
          // exact to within rounding of the 50th digit (never a float drift).
          const residual = result.mul(divisor.toString()).minus(raw.toString()).abs();
          const bound = new Decimal(raw.toString()).abs().times('1e-35').plus('1e-35');
          expect(residual.lte(bound)).toBe(true);
          // Dividing by 1 is exact.
          expect(div(paise(raw), '1').toString()).toBe(raw.toString());
        },
      ),
      { numRuns: 250 },
    );
  });

  it('mulRate: zero rate gives zero, non-negative rate is monotone, and JS number rate throws', async () => {
    await fc.assert(
      fc.property(
        fc.bigInt({ min: -1000000000000000n, max: 1000000000000000n }),
        fc.integer({ min: 0, max: 9999 }),
        (raw, rateScaled) => {
          const amount = paise(raw);
          const zero = mulRate(amount, '0');
          expect(zero).toBeInstanceOf(Decimal);
          expect(zero.isZero()).toBe(true);
          expect(() => mulRate(amount, '0').toNumber()).not.toThrow();
          const rate = `${rateScaled}.${(rateScaled % 100).toString().padStart(2, '0')}`;
          const r = mulRate(amount, rate);
          expect(r).toBeInstanceOf(Decimal);
          expect(r.toString()).toBe(new Decimal(raw.toString()).mul(rate).toString());
          // @ts-expect-error — runtime guard rejects a JS number rate.
          expect(() => mulRate(amount, 0.12)).toThrow(MoneyError);
        },
      ),
      { numRuns: 250 },
    );
    await fc.assert(
      fc.property(
        fc.bigInt({ min: 0n, max: 1000000000000n }),
        fc.bigInt({ min: 0n, max: 1000000000000n }),
        fc.integer({ min: 0, max: 10_000 }),
        (a, b, rateScaled) => {
          const low = a <= b ? a : b;
          const high = a <= b ? b : a;
          const rate = `${rateScaled}.0001`;
          const rLow = mulRate(paise(low), rate);
          const rHigh = mulRate(paise(high), rate);
          expect(rHigh.gte(rLow)).toBe(true);
        },
      ),
      { numRuns: 250 },
    );
  });
});

describe('payroll policy DTO: readPolicyPatch', () => {
  it('any JSON value either yields an allowed-keys plain object or throws BadRequestException, never pollutes Object.prototype', async () => {
    await fc.assert(
      fc.property(fc.jsonValue(), (value) => {
        try {
          const out = readPolicyPatch(value);
          expect(out).toBeTypeOf('object');
          expect(out).not.toBeNull();
          expect(Array.isArray(out)).toBe(false);
          expect(Object.getPrototypeOf(out)).toBe(Object.prototype);
          for (const key of Object.keys(out)) {
            expect(KNOWN_POLICY_KEYS.has(key)).toBe(true);
          }
        } catch (err) {
          expect(err).toBeInstanceOf(BadRequestException);
        }
        expect(({} as Record<string, unknown>).polluted).toBeUndefined();
        expect((Object.prototype as Record<string, unknown>).polluted).toBeUndefined();
        expect((Object.prototype as Record<string, unknown>).isAdmin).toBeUndefined();
      }),
      { numRuns: 400 },
    );
  });

  it('unknown keys always throw BadRequestException, including __proto__ / constructor / prototype payloads', async () => {
    await fc.assert(
      fc.property(
        fc.oneof(
          fc.constant('__proto__'),
          fc.constant('constructor'),
          fc.constant('prototype'),
          fc.string({ minLength: 1 }).filter((k) => !KNOWN_POLICY_KEYS.has(k)),
        ),
        fc.jsonValue(),
        (key, val) => {
          const input: Record<string, unknown> = {};
          Object.defineProperty(input, key, { value: val, enumerable: true, configurable: true, writable: true });
          let thrown: unknown;
          try {
            readPolicyPatch(input);
          } catch (err) {
            thrown = err;
          }
          expect(thrown).toBeInstanceOf(BadRequestException);
          expect(({} as Record<string, unknown>).polluted).toBeUndefined();
        },
      ),
      { numRuns: 300 },
    );

    // JSON.parse keeps "__proto__" as an own enumerable key: must be rejected as unknown.
    const protoPayload = JSON.parse('{"__proto__": {"polluted": true, "isAdmin": true}}') as Record<string, unknown>;
    expect(Object.keys(protoPayload)).toEqual(['__proto__']);
    expect(() => readPolicyPatch(protoPayload)).toThrow(BadRequestException);
    expect(({} as Record<string, unknown>).polluted).toBeUndefined();
    expect((Object.prototype as Record<string, unknown>).polluted).toBeUndefined();

    // A nested __proto__ under a known key is not a valid value for that key.
    const nested = JSON.parse('{"lopModel": {"__proto__": {"polluted": true}}}');
    expect(() => readPolicyPatch(nested)).toThrow(BadRequestException);
    expect(({} as Record<string, unknown>).polluted).toBeUndefined();

    // Non-object roots always throw BadRequestException, never TypeError.
    for (const root of [null, undefined, [], 'policy', 42, true]) {
      expect(() => readPolicyPatch(root)).toThrow(BadRequestException);
    }
  });

  it('valid policy patches round-trip values with only allowed keys and correct normalisation', async () => {
    const validPatchArb = fc.record(
      {
        lopModel: fc.constantFrom('FIXED_DIVISOR', 'CALENDAR_DAYS'),
        lopDivisor: fc.integer({ min: 1, max: 31 }),
        otDivisorDays: fc.integer({ min: 1, max: 365 }),
        otHoursPerDay: fc.integer({ min: 1, max: 24 }),
        otMultiplier: fc.constantFrom('1', '1.5', '2', '2.25'),
        wageFloorEnabled: fc.boolean(),
        gratuityProvisionRate: fc.constantFrom('0', '0.0481', '4.812'),
        bonusProvisionRate: fc.constantFrom('0', '0.0833', '8.33'),
        minimumNetPaise: fc.oneof(fc.constant(null), fc.stringMatching(/^\d{1,12}$/)),
        esiWageComponents: fc.oneof(
          fc.constant(null),
          fc.array(fc.stringMatching(/^[A-Za-z][A-Za-z0-9_]{0,31}$/), { maxLength: 5 }),
        ),
        roundingReconciliation: fc.constantFrom('BALANCE', 'COMPONENT_SUM'),
        requireLockedAttendance: fc.boolean(),
        periodCredit: fc.boolean(),
        esiAutoApplicability: fc.boolean(),
        esiApplicabilityComponents: fc.oneof(
          fc.constant(null),
          fc.array(fc.stringMatching(/^[A-Za-z][A-Za-z0-9_]{0,31}$/), { maxLength: 5 }),
        ),
        esiLimitCrossingAction: fc.constantFrom('WARN', 'BLOCK'),
        incentiveGrossUpRate: fc.constantFrom('0', '0.5', '1', '0.1234'),
        incentiveGrossUpCodes: fc.oneof(
          fc.constant(null),
          fc.array(fc.stringMatching(/^[A-Za-z][A-Za-z0-9_]{0,31}$/), { maxLength: 5 }),
        ),
      },
      { requiredKeys: [] },
    );
    await fc.assert(
      fc.property(validPatchArb, (patch) => {
        const out = readPolicyPatch(patch);
        for (const key of Object.keys(out)) {
          expect(KNOWN_POLICY_KEYS.has(key)).toBe(true);
        }
        for (const key of Object.keys(patch)) {
          expect(Object.prototype.hasOwnProperty.call(out, key)).toBe(true);
        }
        // List-valued fields normalise empty arrays to null.
        if (Array.isArray(patch.esiWageComponents) && patch.esiWageComponents.length === 0) {
          expect(out.esiWageComponents).toBeNull();
        }
        if (Array.isArray(patch.incentiveGrossUpCodes) && patch.incentiveGrossUpCodes.length === 0) {
          expect(out.incentiveGrossUpCodes).toBeNull();
        }
        expect(({} as Record<string, unknown>).polluted).toBeUndefined();
      }),
      { numRuns: 300 },
    );
  });
});
