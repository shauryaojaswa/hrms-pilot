/**
 * Property + concrete tests for the canonical rule-pack merge.
 *
 * Regression targets (F-02):
 *  - a tenant pack overrides platform packs with the same key ONLY inside the
 *    tenant pack's effective interval; outside it the platform pack survives;
 *  - platform sub-intervals remain deterministic and non-overlapping;
 *  - resolveRulePack returns the tenant override inside its interval and the
 *    platform pack (including historical financial years) outside it.
 */
import { describe, expect, it } from 'vitest';
import * as fc from 'fast-check';
import {
  RulePackError,
  resolveRulePack,
  type RulePack,
  type RulePackCode,
} from '@hrms/payroll-engine';
import { mergeRulePacks, type TenantPackRow } from '../src/packs.js';
import { normalizePayload, rowToPack } from '../src/packs.js';

const DAY_MS = 86_400_000;
const BASE_MS = Date.UTC(2020, 0, 1);

function dateOf(dayOffset: number): string {
  return new Date(BASE_MS + dayOffset * DAY_MS).toISOString().slice(0, 10);
}

function pack(
  code: RulePackCode,
  version: string,
  effectiveFrom: string,
  effectiveTo: string | null,
  state: string | null = 'MH',
  localBody: string | null = null,
): RulePack {
  return {
    code,
    version,
    effectiveFrom,
    effectiveTo,
    state,
    localBody,
    notes: [],
    payload: {},
  };
}

describe('mergeRulePacks — interval-subtraction override', () => {
  it('keeps historical platform packs and splits the overlapping platform pack (FY2025-26 / FY2026-27)', () => {
    const platform = [
      pack('TDS', 'FY2025-26', '2025-04-01', '2026-03-31', null),
      pack('TDS', 'FY2026-27', '2026-04-01', '2027-03-31', null),
    ];
    const tenant = [pack('TDS', 'tenant-2026-h1', '2026-04-01', '2026-06-30', null)];

    const merged = mergeRulePacks(platform, tenant);
    expect(merged.map((p) => [p.version, p.effectiveFrom, p.effectiveTo])).toEqual([
      ['FY2025-26', '2025-04-01', '2026-03-31'],
      ['tenant-2026-h1', '2026-04-01', '2026-06-30'],
      ['FY2026-27', '2026-07-01', '2027-03-31'],
    ]);

    expect(resolveRulePack(merged, 'TDS', '2026-03-31').version).toBe('FY2025-26');
    expect(resolveRulePack(merged, 'TDS', '2026-04-01').version).toBe('tenant-2026-h1');
    expect(resolveRulePack(merged, 'TDS', '2026-06-30').version).toBe('tenant-2026-h1');
    expect(resolveRulePack(merged, 'TDS', '2026-07-01').version).toBe('FY2026-27');
    expect(resolveRulePack(merged, 'TDS', '2026-07-15').version).toBe('FY2026-27');
  });

  it('subtracts two disjoint tenant intervals for the same key from one open-ended platform pack', () => {
    const platform = [pack('PT', 'plat', '2024-04-01', null, 'MH')];
    const tenant = [
      pack('PT', 'ten-a', '2026-04-01', '2026-05-31', 'MH'),
      pack('PT', 'ten-b', '2026-06-01', '2026-07-31', 'MH'),
    ];
    const merged = mergeRulePacks(platform, tenant);
    expect(merged.map((p) => [p.version, p.effectiveFrom, p.effectiveTo])).toEqual([
      ['plat', '2024-04-01', '2026-03-31'],
      ['ten-a', '2026-04-01', '2026-05-31'],
      ['ten-b', '2026-06-01', '2026-07-31'],
      ['plat', '2026-08-01', null],
    ]);
    expect(resolveRulePack(merged, 'PT', '2026-05-15', 'MH').version).toBe('ten-a');
    expect(resolveRulePack(merged, 'PT', '2026-06-15', 'MH').version).toBe('ten-b');
    expect(resolveRulePack(merged, 'PT', '2026-08-01', 'MH').version).toBe('plat');
  });

  it('splits a platform pack when a tenant interval sits strictly in its middle', () => {
    const platform = [pack('PF', 'plat', '2020-01-01', '2030-12-31', null)];
    const tenant = [pack('PF', 'ten', '2026-09-17', '2026-09-30', null)];
    const merged = mergeRulePacks(platform, tenant);
    expect(merged.map((p) => [p.version, p.effectiveFrom, p.effectiveTo])).toEqual([
      ['plat', '2020-01-01', '2026-09-16'],
      ['ten', '2026-09-17', '2026-09-30'],
      ['plat', '2026-10-01', '2030-12-31'],
    ]);
    // Platform packs for other keys/periods are untouched.
    expect(merged.filter((p) => p.version === 'plat')).toHaveLength(2);
  });

  it('does not override a platform pack with a different state or local body', () => {
    const platform = [
      pack('PT', 'plat-mh', '2024-04-01', null, 'MH', null),
      pack('PT', 'plat-ka', '2024-04-01', null, 'KA', null),
    ];
    const tenant = [pack('PT', 'ten-ka', '2026-04-01', '2026-06-30', 'KA', null)];
    const merged = mergeRulePacks(platform, tenant);
    expect(merged.map((p) => [p.version, p.effectiveFrom, p.effectiveTo])).toEqual([
      ['plat-ka', '2024-04-01', '2026-03-31'],
      ['ten-ka', '2026-04-01', '2026-06-30'],
      ['plat-ka', '2026-07-01', null],
      ['plat-mh', '2024-04-01', null],
    ]);
  });

  it('is deterministic and independent of the input ordering', () => {
    const a = [
      pack('TDS', 'z', '2025-04-01', '2026-03-31', null),
      pack('TDS', 'a', '2026-04-01', '2027-03-31', null),
      pack('PT', 'mh', '2025-04-01', null, 'MH'),
    ];
    const b = [
      pack('PT', 'mh-tenant', '2026-04-01', '2026-06-30', 'MH'),
      pack('TDS', 'tenant', '2026-04-01', '2026-06-30', null),
    ];
    const one = mergeRulePacks(a, b).map((p) => `${p.code}|${p.state ?? ''}|${p.localBody ?? ''}|${p.effectiveFrom}|${p.effectiveTo ?? ''}|${p.version}`);
    const two = mergeRulePacks([...a].reverse(), [...b].reverse()).map((p) => `${p.code}|${p.state ?? ''}|${p.localBody ?? ''}|${p.effectiveFrom}|${p.effectiveTo ?? ''}|${p.version}`);
    expect(one).toEqual(two);
  });
});

describe('mergeRulePacks — fast-check interval override properties', () => {
  interface IntervalSpec {
    startDay: number;
    length: number;
    open: boolean;
  }

  const intervalArb: fc.Arbitrary<IntervalSpec> = fc.record({
    startDay: fc.integer({ min: 0, max: 3000 }),
    length: fc.integer({ min: 0, max: 800 }),
    open: fc.boolean(),
  });

  interface KeySpec {
    code: RulePackCode;
    state: string | null;
    localBody: string | null;
  }

  const KEYS: KeySpec[] = [
    { code: 'PT', state: 'MH', localBody: null },
    { code: 'PT', state: 'KA', localBody: null },
    { code: 'TDS', state: null, localBody: null },
    { code: 'LWF', state: 'MH', localBody: 'PUNE' },
  ];

  const keyIndexArb = fc.integer({ min: 0, max: KEYS.length - 1 });

  const specArb = fc.record({
    platform: fc.array(intervalArb, { minLength: KEYS.length, maxLength: KEYS.length }),
    tenants: fc.array(
      fc.record({ key: keyIndexArb, interval: intervalArb }),
      { minLength: 0, maxLength: 6 },
    ),
    samples: fc.array(fc.integer({ min: -60, max: 4200 }), {
      minLength: 1000,
      maxLength: 1000,
    }),
  });

  it('for every sampled date: tenant pack inside its interval, surviving platform pack outside, throw only when uncovered', async () => {
    await fc.assert(
      fc.property(specArb, ({ platform: platformSpecs, tenants: tenantSpecs, samples }) => {
        const platform: RulePack[] = KEYS.map((key, index) => {
          const spec = platformSpecs[index]!;
          return pack(
            key.code,
            `plat-${index}`,
            dateOf(spec.startDay),
            spec.open ? null : dateOf(spec.startDay + spec.length),
            key.state,
            key.localBody,
          );
        });
        const tenant: RulePack[] = tenantSpecs.map((entry, index) => {
          const key = KEYS[entry.key]!;
          return pack(
            key.code,
            `tenant-${index}`,
            dateOf(entry.interval.startDay),
            entry.interval.open ? null : dateOf(entry.interval.startDay + entry.interval.length),
            key.state,
            key.localBody,
          );
        });
        const merged = mergeRulePacks(platform, tenant);

        for (const dayOffset of samples) {
          const asOf = dateOf(dayOffset);
          for (const [keyIndex, key] of KEYS.entries()) {
            const coveringTenant = tenant.filter(
              (p) =>
                p.code === key.code &&
                p.state === key.state &&
                p.localBody === key.localBody &&
                p.effectiveFrom <= asOf &&
                (p.effectiveTo === null || p.effectiveTo >= asOf),
            );
            const plat = platform[keyIndex]!;
            const platformCovers =
              plat.effectiveFrom <= asOf && (plat.effectiveTo === null || plat.effectiveTo >= asOf);

            if (coveringTenant.length > 0) {
              const resolved = resolveRulePack(
                merged,
                key.code,
                asOf,
                key.state ?? undefined,
                key.localBody,
              );
              // The override wins inside its interval regardless of version
              // strings (overlapping tenant packs are outside this property's
              // deterministic precedence but still resolve to a tenant pack).
              expect(coveringTenant.map((p) => p.version)).toContain(resolved.version);
            } else if (platformCovers) {
              const resolved = resolveRulePack(
                merged,
                key.code,
                asOf,
                key.state ?? undefined,
                key.localBody,
              );
              expect(resolved.version).toBe(plat.version);
            } else {
              expect(() =>
                resolveRulePack(merged, key.code, asOf, key.state ?? undefined, key.localBody),
              ).toThrow(RulePackError);
            }
          }
        }
      }),
      { numRuns: 10 },
    );
  });

  it('never leaves overlapping platform sub-intervals for the same key and version', async () => {
    const singleArb = fc.record({
      platform: intervalArb,
      tenants: fc.array(intervalArb, { minLength: 0, maxLength: 4 }),
    });
    await fc.assert(
      fc.property(singleArb, ({ platform: platSpec, tenants }) => {
        const platform = [
          pack('PT', 'plat', dateOf(platSpec.startDay), platSpec.open ? null : dateOf(platSpec.startDay + platSpec.length), 'MH'),
        ];
        const tenant = tenants.map((spec, i) =>
          pack('PT', `tenant-${i}`, dateOf(spec.startDay), spec.open ? null : dateOf(spec.startDay + spec.length), 'MH'),
        );
        const merged = mergeRulePacks(platform, tenant);
        const remaining = merged.filter((p) => p.version === 'plat');
        remaining.sort((a, b) => (a.effectiveFrom < b.effectiveFrom ? -1 : 1));
        for (let i = 0; i + 1 < remaining.length; i++) {
          const current = remaining[i]!;
          const next = remaining[i + 1]!;
          expect(current.effectiveTo).not.toBeNull();
          if (current.effectiveTo !== null) {
            expect(current.effectiveFrom <= current.effectiveTo).toBe(true);
            expect(current.effectiveTo < next.effectiveFrom).toBe(true);
          }
        }
      }),
      { numRuns: 100 },
    );
  });
});

describe('rowToPack — validate on load', () => {
  const validPtPayload = {
    variants: [
      {
        gender: null,
        ageMinYears: null,
        ageMaxYears: null,
        frequency: 'MONTHLY',
        chargeMonths: [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12],
        basis: 'GROSS',
        slabBasis: 'MONTHLY',
        monthOverride: null,
        slabs: [
          { minPaise: '0', maxPaise: '999999', amountPaise: '20000' },
          { minPaise: '1000000', maxPaise: null, amountPaise: '30000' },
        ],
      },
    ],
  };

  function row(overrides: Partial<TenantPackRow> = {}): TenantPackRow {
    return {
      code: 'PT',
      state: 'MH',
      local_body: null,
      version: '2026.1',
      effective_from: '2026-04-01',
      effective_to: null,
      payload: validPtPayload,
      notes: ['test'],
      ...overrides,
    };
  }

  it('normalises Paise strings inside nested payloads and keeps other fields intact', () => {
    const normalised = normalizePayload({
      amountPaise: '12345',
      nested: [{ maxPaise: '-50', label: '123' }],
      rate: '0.12',
    });
    expect(normalised).toEqual({
      amountPaise: 12345n,
      nested: [{ maxPaise: -50n, label: '123' }],
      rate: '0.12',
    });
    const converted = rowToPack(row());
    const slab = (converted.payload as typeof validPtPayload).variants[0]!.slabs[0]!;
    expect(slab.minPaise).toBe(0n);
    expect(slab.amountPaise).toBe(20000n);
  });

  it('fails closed on corrupt stored JSON, naming code and version and problems', () => {
    const corrupt = row({
      code: 'TDS',
      version: 'broken-9',
      payload: { financialYear: '2026-27' },
    });
    expect(() => rowToPack(corrupt)).toThrow(RulePackError);
    try {
      rowToPack(corrupt);
    } catch (error) {
      const message = (error as Error).message;
      expect(message).toContain('TDS');
      expect(message).toContain('broken-9');
      expect(message.length).toBeGreaterThan('TDS broken-9'.length);
    }
  });
});
