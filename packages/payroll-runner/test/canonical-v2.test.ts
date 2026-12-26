/**
 * Canonical V2 encoder tests — F-08 injectivity and collision resistance.
 */
import { describe, expect, it } from 'vitest';
import * as fc from 'fast-check';
import { Decimal } from '@hrms/money';
import { canonicalEncodeV2 } from '../src/canonical-v2.js';

describe('canonicalEncodeV2 — structural collisions that V1 allowed', () => {
  it('distinguishes [undefined], [] and [null]', () => {
    expect(canonicalEncodeV2([undefined])).not.toBe(canonicalEncodeV2([]));
    expect(canonicalEncodeV2([undefined])).not.toBe(canonicalEncodeV2([null]));
    expect(canonicalEncodeV2([])).not.toBe(canonicalEncodeV2([null]));
    expect(canonicalEncodeV2([undefined, 1])).not.toBe(canonicalEncodeV2([1]));
  });

  it('distinguishes Decimal("100"), the plain object {__decimal:"100"} and the string "100"', () => {
    const decimal = new Decimal('100');
    expect(canonicalEncodeV2(decimal)).toBe('d:100;');
    expect(canonicalEncodeV2(decimal)).not.toBe(canonicalEncodeV2({ __decimal: '100' }));
    expect(canonicalEncodeV2(decimal)).not.toBe(canonicalEncodeV2('100'));
    expect(canonicalEncodeV2(decimal)).not.toBe(canonicalEncodeV2(100n));
  });

  it('distinguishes string "100", bigint 100n and number 100', () => {
    expect(new Set([
      canonicalEncodeV2('100'),
      canonicalEncodeV2(100n),
      canonicalEncodeV2(100),
    ]).size).toBe(3);
    expect(canonicalEncodeV2(100n)).toBe('i:100;');
    expect(canonicalEncodeV2(100)).toBe('e:100;');
    expect(canonicalEncodeV2('100')).toBe('s3:100');
  });

  it('distinguishes a Date from {} and from its ISO string', () => {
    const d = new Date('2020-01-01T00:00:00.000Z');
    expect(canonicalEncodeV2(d)).toBe('t24:2020-01-01T00:00:00.000Z');
    expect(canonicalEncodeV2(d)).not.toBe(canonicalEncodeV2({}));
    expect(canonicalEncodeV2(d)).not.toBe(canonicalEncodeV2(d.toISOString()));
  });

  it('distinguishes null, undefined, boolean, number and their string spellings', () => {
    const values: unknown[] = [
      null,
      undefined,
      true,
      false,
      'true',
      'null',
      'undefined',
      0,
      -0,
      '0',
      0n,
      'n;',
      'u;',
    ];
    const encodings = values.map((v) => canonicalEncodeV2(v));
    expect(encodings[3]).not.toBe(encodings[4]);
    expect(encodings[0]).not.toBe(encodings[5]);
    expect(encodings[1]).not.toBe(encodings[6]);
    // -0 and 0 intentionally encode identically (same mathematical number).
    expect(canonicalEncodeV2(-0)).toBe(canonicalEncodeV2(0));
    // Everything except the intentional -0/0 pair must be distinct.
    const distinct = new Set(
      values.filter((v) => !Object.is(v, -0)).map((v) => canonicalEncodeV2(v)),
    );
    expect(distinct.size).toBe(values.length - 1);
  });

  it('refuses NaN, Infinity and -Infinity instead of hashing them as null', () => {
    for (const bad of [Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY]) {
      expect(() => canonicalEncodeV2(bad)).toThrow(TypeError);
      expect(() => canonicalEncodeV2({ amount: bad })).toThrow(TypeError);
      expect(() => canonicalEncodeV2([bad])).toThrow(TypeError);
    }
  });

  it('strictIntegers refuses unsafe integers and floats, lenient mode encodes them deterministically', () => {
    for (const bad of [1.5, -0.25, Number.MAX_SAFE_INTEGER + 1]) {
      expect(() => canonicalEncodeV2(bad, { strictIntegers: true })).toThrow(TypeError);
      expect(canonicalEncodeV2(bad)).toBe(`e:${String(bad)};`);
    }
    expect(canonicalEncodeV2(1.5, { strictIntegers: false })).toBe('e:1.5;');
  });

  it('rejects cyclic values (object and array cycles) with TypeError', () => {
    const obj: Record<string, unknown> = {};
    obj.self = obj;
    expect(() => canonicalEncodeV2(obj)).toThrow(TypeError);

    const arr: unknown[] = [];
    arr.push(arr);
    expect(() => canonicalEncodeV2(arr)).toThrow(TypeError);

    // A repeated (shared) but acyclic reference is allowed.
    const shared = { a: 1 };
    expect(() => canonicalEncodeV2({ x: shared, y: shared })).not.toThrow();
  });

  it('uses UTF-8 byte lengths for strings and frames array/object members', () => {
    expect(canonicalEncodeV2('é')).toBe('s2:é');
    expect(canonicalEncodeV2('😀')).toBe('s4:😀');
    expect(canonicalEncodeV2(['a', 'b'])).toBe('A2:4:s1:a4:s1:b');
    expect(canonicalEncodeV2({ b: 1, a: 2 })).toBe('O2:1:a4:e:2;1:b4:e:1;');
    // Plain objects omit undefined-valued keys (explicit x: undefined equals
    // omitted x), while arrays keep undefined as u;.
    expect(canonicalEncodeV2({ a: undefined })).toBe('O0:');
    expect(canonicalEncodeV2({ a: undefined })).toBe(canonicalEncodeV2({}));
    expect(canonicalEncodeV2([undefined])).toBe('A1:2:u;');
  });

  it('omits undefined object properties just like JSON.stringify, but keeps null', () => {
    expect(canonicalEncodeV2({ a: 1, b: undefined })).toBe(canonicalEncodeV2({ a: 1 }));
    expect(canonicalEncodeV2({ a: 1, b: null })).not.toBe(canonicalEncodeV2({ a: 1 }));
    expect(canonicalEncodeV2({ a: undefined })).toBe(canonicalEncodeV2({}));
    expect(canonicalEncodeV2([undefined])).not.toBe(canonicalEncodeV2([]));
    expect(canonicalEncodeV2([undefined])).not.toBe(canonicalEncodeV2([null]));
  });
});

describe('canonicalEncodeV2 — fast-check properties', () => {
  it('is deterministic and independent of object key insertion order', async () => {
    const entryArb = fc.tuple(
      fc.string({ minLength: 1, maxLength: 12 }),
      fc.oneof(
        fc.integer({ min: -100000, max: 100000 }),
        fc.bigInt({ min: -100000n, max: 100000n }),
        fc.string({ maxLength: 20 }),
        fc.boolean(),
        fc.constant(null),
        fc.constant(undefined),
      ),
    );
    await fc.assert(
      fc.property(fc.array(entryArb, { maxLength: 8 }), (entries) => {
        // Deduplicate keys first: duplicate keys in Object.fromEntries differ
        // by which value wins, which is not an ordering property.
        const unique = [...new Map(entries).entries()];
        const forward = Object.fromEntries(unique);
        const reverse = Object.fromEntries([...unique].reverse());
        const once = canonicalEncodeV2(forward);
        expect(canonicalEncodeV2(forward)).toBe(once);
        expect(canonicalEncodeV2(reverse)).toBe(once);
      }),
      { numRuns: 200 },
    );
  });

  it('never equates different primitive types', async () => {
    const stringArb = fc.string({ maxLength: 8 });
    const intArb = fc.integer({ min: -1000, max: 1000 });
    await fc.assert(
      fc.property(stringArb, intArb, (text, int) => {
        const encodings = [
          canonicalEncodeV2(text),
          canonicalEncodeV2(BigInt(int)),
          canonicalEncodeV2(int),
          canonicalEncodeV2(new Decimal(int)),
          canonicalEncodeV2(Boolean(int % 2)),
          canonicalEncodeV2(new Date(Date.UTC(2020, 0, 1 + (Math.abs(int) % 365)))),
        ];
        // Same underlying content may appear across types, so the distinct
        // typed encodings must all carry different prefix tags.
        const tags = encodings.map((e) => e.slice(0, 2));
        expect(new Set(tags).size).toBe(encodings.length);
        expect(new Set(encodings).size).toBe(encodings.length);
      }),
      { numRuns: 200 },
    );
  });

  it('frames arbitrary delimiter-containing strings so shifting field boundaries changes the encoding', async () => {
    const delimiterArb = fc.array(
      fc.constantFrom('a', 'b', ':', ';', '|', '0', '1', 'é', '😀'),
      { minLength: 0, maxLength: 30 },
    ).map((chars) => chars.join(''));
    await fc.assert(
      fc.property(delimiterArb, delimiterArb, (a, b) => {
        const pair = canonicalEncodeV2([a, b]);
        const combined = canonicalEncodeV2([a + b]);
        expect(pair).not.toBe(combined);
        const objectAb = canonicalEncodeV2({ a, b });
        const objectShifted = canonicalEncodeV2({ a: a + ':' + b });
        expect(objectAb).not.toBe(objectShifted);
      }),
      { numRuns: 300 },
    );
  });

  it('encodes random nested values without crashing (except intentionally unsupported numbers)', async () => {
    const stringArb = fc.string({ maxLength: 15 });
    const leafArb = fc.oneof(
      fc.constant(null),
      fc.constant(undefined),
      fc.boolean(),
      fc.integer({ min: -100000, max: 100000 }),
      fc.bigInt({ min: -100000n, max: 100000n }),
      stringArb,
      stringArb.map((s) => new Decimal(s.length === 0 ? '0' : String(s.length))),
      fc.integer({ min: 0, max: 10000 }).map((d) => new Date(Date.UTC(2020, 0, 1 + d))),
    );
    const valueArb = fc.oneof(
      leafArb,
      fc.array(leafArb, { maxLength: 5 }),
      fc.dictionary(fc.string({ maxLength: 8 }), leafArb),
    );
    await fc.assert(
      fc.property(valueArb, (value) => {
        const encoded = canonicalEncodeV2(value);
        expect(typeof encoded).toBe('string');
        expect(canonicalEncodeV2(value)).toBe(encoded);
      }),
      { numRuns: 300 },
    );
  });
});
