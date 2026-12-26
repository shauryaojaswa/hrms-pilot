/**
 * F-05: lossless frozen-snapshot codec tests.
 *
 * Pure property tests (fast-check, 2000 generated values) plus explicit
 * adversarial cases (tag-looking strings/objects, "__proto__"/"constructor"
 * keys, negative bigints, tiny Decimal exponents, unicode), and a real
 * Postgres round-trip on the seeded tenant using the orchestrator's Phase 1
 * freeze path.
 */
import assert from 'node:assert/strict';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import * as fc from 'fast-check';
import pg from 'pg';
import { Decimal } from '@hrms/money';
import {
  ENGINE_VERSION,
  computeEmployeePayroll,
  hashObject,
  type ComputeInput,
  type EmployeeSnapshot,
  type PeriodContext,
} from '@hrms/payroll-engine';
import { assembleSnapshots, loadEffectivePacks } from '@hrms/payroll-runner';
import {
  decodeTypedSnapshot,
  encodeTypedSnapshot,
  SNAPSHOT_ENCODING_VERSION,
} from '../../../packages/payroll-runner/src/snapshot-codec.js';
import { freezeRunInputs, withFrozenSnapshotTransaction } from '../../../packages/payroll-runner/src/run-orchestration.js';
import {
  ACTOR_ID,
  APP_URL,
  DEFAULT_POLICY,
  OWNER_URL,
  insertRun,
  seedTenant,
} from './helpers.js';

function assertSame(actual: unknown, expected: unknown, path = '$'): void {
  if (expected === null || expected === undefined) {
    assert.ok(actual === expected, `${path}: expected ${String(expected)}, got ${String(actual)}`);
    return;
  }
  const type = typeof expected;
  if (type === 'bigint') {
    assert.ok(typeof actual === 'bigint' && actual === expected, `${path}: bigint mismatch`);
    return;
  }
  if (type === 'number') {
    assert.ok(typeof actual === 'number' && Object.is(actual, expected), `${path}: number mismatch`);
    return;
  }
  if (type === 'string' || type === 'boolean') {
    assert.ok(actual === expected, `${path}: ${type} mismatch`);
    return;
  }
  if (Decimal.isDecimal(expected)) {
    assert.ok(Decimal.isDecimal(actual), `${path}: expected Decimal`);
    assert.ok((actual as Decimal).equals(expected as Decimal), `${path}: Decimal mismatch`);
    return;
  }
  if (expected instanceof Date) {
    assert.ok(actual instanceof Date, `${path}: expected Date`);
    assert.equal((actual as Date).getTime(), expected.getTime(), `${path}: Date mismatch`);
    return;
  }
  if (Array.isArray(expected)) {
    assert.ok(Array.isArray(actual), `${path}: expected array`);
    assert.equal((actual as unknown[]).length, expected.length, `${path}: array length`);
    for (let i = 0; i < expected.length; i++) {
      assert.ok(i in (actual as unknown[]), `${path}[${i}]: missing element`);
      assertSame((actual as unknown[])[i], expected[i], `${path}[${i}]`);
    }
    return;
  }
  assert.equal(typeof actual, 'object', `${path}: expected object`);
  assert.equal(Object.getPrototypeOf(actual), Object.getPrototypeOf(expected), `${path}: prototype`);
  const expectedKeys = Object.keys(expected as Record<string, unknown>).sort();
  const actualKeys = Object.keys(actual as Record<string, unknown>).sort();
  assert.deepEqual(actualKeys, expectedKeys, `${path}: own keys`);
  for (const key of expectedKeys) {
    assertSame(
      (actual as Record<string, unknown>)[key],
      (expected as Record<string, unknown>)[key],
      `${path}.${key}`,
    );
  }
}

function decimalArb(): fc.Arbitrary<Decimal> {
  return fc
    .tuple(
      fc.boolean(),
      fc.integer({ min: 0, max: 999_999_999_999 }),
      fc.integer({ min: 0, max: 999_999 }),
      fc.integer({ min: -30, max: 30 }),
    )
    .map(([negative, whole, frac, exponent]) => {
      const text = `${negative ? '-' : ''}${whole}.${String(frac).padStart(6, '0')}e${exponent}`;
      return new Decimal(text);
    });
}

function valueArb(): fc.Arbitrary<unknown> {
  const keyArb = fc.oneof(
    fc.constant('__proto__'),
    fc.constant('constructor'),
    fc.constant('prototype'),
    fc.constant('t'),
    fc.constant('v'),
    fc.constant('__bigint'),
    fc.constant('__decimal'),
    fc.string({ minLength: 0, maxLength: 12 }),
  );
  const adversarialStrings = [
    '__bigint',
    '__decimal',
    '{"t":"bigint","v":"1"}',
    '["i","1"]',
    '["s","x"]',
    '',
    '\u0000\uD83D\uDE00\u0939\u093F\u0902\u0926\u0940',
  ];
  const stringArb = fc.oneof(
    fc.string({ maxLength: 20 }),
    ...adversarialStrings.map((text) => fc.constant(text)),
  );
  return fc.letrec((tie) => ({
    value: fc.oneof(
      { maxDepth: 4 },
      fc.constant(null),
      fc.constant(undefined),
      fc.boolean(),
      fc.integer({ min: Number.MIN_SAFE_INTEGER, max: Number.MAX_SAFE_INTEGER }),
      fc.double({ noNaN: true, noDefaultInfinity: true }),
      stringArb,
      fc.bigInt({ min: -(2n ** 60n), max: 2n ** 60n }),
      decimalArb(),
      fc.integer({ min: -2_208_988_800_000, max: 4_102_444_800_000 }).map((ms) => new Date(ms)),
      fc.array(tie('value'), { maxLength: 4 }),
      fc.array(fc.tuple(keyArb, tie('value')), { maxLength: 5 }).map((entries) => {
        const out: Record<string, unknown> = {};
        for (const [key, value] of entries) {
          Object.defineProperty(out, key, {
            value,
            enumerable: true,
            writable: true,
            configurable: true,
          });
        }
        return out;
      }),
    ),
  })).value;
}

describe('snapshot-codec (pure)', () => {
  it('round-trips adversarial values and prevents tag/prototype collisions', () => {
    const protoKeyObject: Record<string, unknown> = {};
    Object.defineProperty(protoKeyObject, '__proto__', {
      value: { polluted: true },
      enumerable: true,
      writable: true,
      configurable: true,
    });
    protoKeyObject['constructor'] = 'not-a-function';
    protoKeyObject['__bigint'] = '__bigint';

    const original: Record<string, unknown> = {
      nullValue: null,
      undefinedValue: undefined,
      boolTrue: true,
      boolFalse: false,
      numZero: 0,
      numNegativeZero: -0,
      numNegative: -123456789,
      numFloat: 1e-7,
      s1: '__bigint',
      s2: '__decimal',
      s3: '{"t":"bigint","v":"1"}',
      s4: '["i","1"]',
      unicode: '\u0939\u093F\u0902\u0926\u0940 \uD83D\uDE00',
      bigintMax: 2n ** 60n,
      bigintMin: -(2n ** 60n),
      decimalPos: new Decimal('123456789.123456789'),
      decimalNeg: new Decimal('-0.000000000000000000000001e-10'),
      date: new Date('2026-12-26T01:02:03.456Z'),
      nested: [1n, new Decimal('2.5'), [null, undefined, { deep: true }]],
      protoKeyObject,
    };
    const text = encodeTypedSnapshot(original);
    const decoded = decodeTypedSnapshot<Record<string, unknown>>(text);
    assertSame(decoded, original);
    assert.equal(
      Object.getPrototypeOf(decoded),
      Object.prototype,
      'decoded root must keep a plain prototype',
    );
    assert.equal(
      Object.getPrototypeOf(decoded['protoKeyObject']),
      Object.prototype,
      '__proto__ must be an own data property, not a prototype mutation',
    );
    assert.ok(Object.hasOwn(decoded['protoKeyObject'] as object, '__proto__'));
    assert.equal(({} as Record<string, unknown>)['polluted'], undefined);
    assert.equal(encodeTypedSnapshot(decoded), text);
    // Deterministic key order independent of insertion order.
    assert.equal(
      encodeTypedSnapshot({ b: 1, a: 2 }),
      encodeTypedSnapshot({ a: 2, b: 1 }),
    );
    // User JSON that looks like a tag encodes as a string, never as a tag.
    assert.equal(encodeTypedSnapshot('__bigint'), '["s","__bigint"]');
    assert.equal(encodeTypedSnapshot(123n), '["i","123"]');
    assert.equal(encodeTypedSnapshot(new Decimal('1.25')), '["d","1.25"]');
  });

  it('rejects unsupported values and malformed encoded text', () => {
    const circular: Record<string, unknown> = {};
    circular['self'] = circular;
    expect(() => encodeTypedSnapshot(() => 1)).toThrow(/function/);
    expect(() => encodeTypedSnapshot(Symbol('x'))).toThrow(/symbol/);
    expect(() => encodeTypedSnapshot(Number.NaN)).toThrow(/non-finite/);
    expect(() => encodeTypedSnapshot(Number.POSITIVE_INFINITY)).toThrow(/non-finite/);
    expect(() => encodeTypedSnapshot(new Date('not a date'))).toThrow(/invalid Date/);
    expect(() => encodeTypedSnapshot(new Map())).toThrow(/unsupported object/);
    expect(() => encodeTypedSnapshot(circular)).toThrow(/circular/);
    expect(() => encodeTypedSnapshot(new Decimal('NaN'))).toThrow(/non-finite/);

    expect(() => decodeTypedSnapshot('not json')).toThrow(/not valid JSON/);
    expect(() => decodeTypedSnapshot('{"t":"bigint"}')).toThrow(/array tuple/);
    expect(() => decodeTypedSnapshot('["x","1"]')).toThrow(/unknown tag/);
    expect(() => decodeTypedSnapshot('["i","1.5"]')).toThrow(/integer string/);
    expect(() => decodeTypedSnapshot('["m","01"]')).toThrow(/non-canonical number/);
    expect(() => decodeTypedSnapshot('["m","NaN"]')).toThrow(/non-finite/);
    expect(() => decodeTypedSnapshot('["t","2026-13-40T00:00:00.000Z"]')).toThrow(/malformed ISO/);
    expect(() => decodeTypedSnapshot('["o",[["a",["m","1"]],["a",["m","2"]]]]')).toThrow(
      /duplicate object key/,
    );
    expect(() => decodeTypedSnapshot('["d","1.50"]')).toThrow(/non-canonical Decimal/);
  });

  it('property: every generated value round-trips losslessly and hashes identically (2000 runs)', () => {
    fc.assert(
      fc.property(valueArb(), (value) => {
        const text = encodeTypedSnapshot(value);
        const decoded = decodeTypedSnapshot(text);
        assertSame(decoded, value);
        assert.equal(encodeTypedSnapshot(decoded), text);
        assert.equal(hashObject(decoded), hashObject(value));
      }),
      { numRuns: 2000 },
    );
  });
});

describe('snapshot-codec (Postgres round-trip on hrms_sub_b)', () => {
  const owner = new pg.Client({ connectionString: OWNER_URL });
  let tenantId = '';
  let runId = '';
  let employeeId = '';

  beforeAll(async () => {
    await owner.connect();
    const seeded = await seedTenant(owner, {
      prefix: 'codec',
      employees: [{ code: 'CD-1', basicPaise: '15000000', specialPaise: '9000000', tds: true }],
      periodStart: '2026-11-01',
      periodEnd: '2026-11-30',
    });
    tenantId = seeded.tenantId;
    employeeId = seeded.employeeIds[0]!;
    runId = await insertRun(owner, {
      tenantId,
      periodId: seeded.periodId,
      entityId: seeded.entityId,
      createdBy: ACTOR_ID,
    });
  }, 60_000);

  afterAll(async () => {
    if (tenantId) await owner.query('SELECT purge_tenant($1)', [tenantId]).catch(() => undefined);
    await owner.end();
  }, 60_000);

  it('computes byte-identical outputHash/lines after encode → Postgres → decode', async () => {
    const period: PeriodContext = {
      periodStart: '2026-11-01',
      periodEnd: '2026-11-30',
      financialYear: '2026-27',
    };
    const outcome = await withFrozenSnapshotTransaction(APP_URL, tenantId, async (client) => {
      const snapshots = await assembleSnapshots(
        client,
        [employeeId],
        { periodStart: period.periodStart, periodEnd: period.periodEnd },
        { runKind: 'REGULAR' },
      );
      const packs = await loadEffectivePacks(client);
      const originalInput: ComputeInput = {
        snapshot: snapshots[0]!,
        period,
        policy: DEFAULT_POLICY,
        rulePacks: packs,
        engineVersion: ENGINE_VERSION,
        hashVersion: 1,
        runKind: 'REGULAR',
      };
      const originalResult = computeEmployeePayroll(originalInput);

      // Encode/decode in memory first.
      const inMemory = decodeTypedSnapshot<EmployeeSnapshot>(
        encodeTypedSnapshot(originalInput.snapshot),
      );
      const inMemoryResult = computeEmployeePayroll({ ...originalInput, snapshot: inMemory });
      assert.equal(inMemoryResult.outputHash, originalResult.outputHash);
      assert.deepEqual(inMemoryResult.lines, originalResult.lines);

      // Now freeze the real row through Phase 1 (same transaction).
      const frozen = await freezeRunInputs(client, {
        tenantId,
        runId,
        employeeIds: [employeeId],
        period,
        policy: DEFAULT_POLICY,
        runKind: 'REGULAR',
        engineVersion: ENGINE_VERSION,
      });
      expect(frozen.employeeIds).toEqual([employeeId]);
      return { originalResult, originalSnapshot: originalInput.snapshot };
    });

    const row = (
      await owner.query<{
        hash: string;
        canonical_snapshot: string;
        snapshot_encoding_version: number;
        payload: Record<string, unknown>;
      }>(
        `SELECT hash, canonical_snapshot, snapshot_encoding_version::int AS snapshot_encoding_version, payload
           FROM payroll_inputs_snapshot
          WHERE tenant_id = $1 AND run_id = $2 AND employee_id = $3 AND input_rev = 1`,
        [tenantId, runId, employeeId],
      )
    ).rows[0]!;
    expect(Number(row.snapshot_encoding_version)).toBe(SNAPSHOT_ENCODING_VERSION);
    expect(row.hash).toBeTruthy();
    // Legacy payload keeps its shape for existing readers (payload.attendance).
    expect(row.payload['attendance']).toBeTruthy();

    const decoded = decodeTypedSnapshot<EmployeeSnapshot>(row.canonical_snapshot);
    // Tamper guard: stored hash matches decoded content exactly.
    expect(hashObject(decoded)).toBe(row.hash);
    expect(encodeTypedSnapshot(decoded)).toBe(row.canonical_snapshot);

    const run = (
      await owner.query<{ frozen_policy_text: string; frozen_period_text: string; frozen_packs_text: string }>(
        `SELECT frozen_policy_text, frozen_period_text, frozen_packs_text
           FROM payroll_runs WHERE tenant_id = $1 AND id = $2`,
        [tenantId, runId],
      )
    ).rows[0]!;
    const replayedInput: ComputeInput = {
      snapshot: decoded,
      period: decodeTypedSnapshot<PeriodContext>(run.frozen_period_text),
      policy: decodeTypedSnapshot(run.frozen_policy_text),
      rulePacks: decodeTypedSnapshot(run.frozen_packs_text),
      engineVersion: ENGINE_VERSION,
      hashVersion: 1,
      runKind: 'REGULAR',
    };
    const replayed = computeEmployeePayroll(replayedInput);
    // Same per-employee outputHash and money as the pre-freeze compute.
    expect(replayed.outputHash).toBe(outcome.originalResult.outputHash);
    expect(replayed.grossPaise).toBe(outcome.originalResult.grossPaise);
    expect(replayed.netPaise).toBe(outcome.originalResult.netPaise);
    expect(replayed.employeeDeductionsPaise).toBe(outcome.originalResult.employeeDeductionsPaise);
    expect(replayed.employerContributionsPaise).toBe(outcome.originalResult.employerContributionsPaise);
    // Lines are byte-identical to computing the ORIGINAL snapshot with the
    // same frozen packs (the frozen packs' canonical key order only changes
    // the key order of one informational JSON string inside a TDS trace, never
    // money or hashes).
    const expectedLines = computeEmployeePayroll({
      ...replayedInput,
      snapshot: decodeTypedSnapshot<EmployeeSnapshot>(encodeTypedSnapshot(outcome.originalSnapshot)),
    });
    expect(replayed.lines).toEqual(expectedLines.lines);
  });
});
