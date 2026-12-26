/**
 * Wave 2 — rule-pack cache poisoning regression (F-01). Real Postgres.
 *
 * A filtered request (?code=PT) must never cache a partial pack list under the
 * tenant key; filters are applied only after a complete unfiltered read/merge.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import pg from 'pg';
import { DatabaseService } from '../src/db/database.service.js';
import { RulePacksService } from '../src/rule-packs/rule-packs.service.js';

const OWNER_URL =
  process.env.DATABASE_URL ?? 'postgres://postgres:hrms_dev_only@localhost:55432/hrms';

const owner = new pg.Client({ connectionString: OWNER_URL });
let db: DatabaseService;
let service: RulePacksService;
let tenantId: string;

const ptPayload = {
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

const lwfPayload = {
  frequency: 'MONTHLY',
  chargeMonths: [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12],
  employeePaise: '2000',
  employerPaise: '4000',
  employeeRate: null,
  employeeCapPaise: null,
  employerRate: null,
  employerCapPaise: null,
  employerMinPerEstablishmentPaise: null,
  wageThresholdPaise: null,
  supervisoryExclusionAbovePaise: null,
};

async function insertPack(input: {
  code: string;
  state: string | null;
  version: string;
  effectiveFrom: string;
  effectiveTo?: string | null;
  payload: unknown;
  status?: string;
}): Promise<string> {
  const r = await owner.query<{ id: string }>(
    `INSERT INTO rule_packs
       (tenant_id, code, state, version, effective_from, effective_to, payload, status)
     VALUES ($1, $2, $3, $4, $5, $6, $7::jsonb, $8)
     RETURNING id`,
    [
      tenantId,
      input.code,
      input.state,
      input.version,
      input.effectiveFrom,
      input.effectiveTo ?? null,
      JSON.stringify(input.payload),
      input.status ?? 'PUBLISHED',
    ],
  );
  return r.rows[0]!.id;
}

beforeAll(async () => {
  await owner.connect();
  tenantId = (await owner.query(`SELECT provision_tenant('it_wave2_rp_cache') AS id`)).rows[0].id;
  db = new DatabaseService();
  service = new RulePacksService(db);
}, 60_000);

afterAll(async () => {
  await db?.onModuleDestroy().catch(() => undefined);
  await owner.query('SELECT purge_tenant($1)', [tenantId]).catch(() => undefined);
  await owner.end();
}, 60_000);

describe('rule-pack effective cache', () => {
  it('unfiltered cache survives a filtered request and never caches a filtered subset', async () => {
    const ptVersion = `tenant-pt-${Date.now()}`;
    const lwfVersion = `tenant-lwf-${Date.now()}`;
    await insertPack({
      code: 'PT',
      state: 'MH',
      version: ptVersion,
      effectiveFrom: '2026-04-01',
      payload: ptPayload,
    });
    await insertPack({
      code: 'LWF',
      state: 'MH',
      version: lwfVersion,
      effectiveFrom: '2026-04-01',
      payload: lwfPayload,
    });

    // A browser filter request (?code=PT) primes the tenant cache.
    const filtered = await service.effective(tenantId, { code: 'PT' });
    expect(filtered.some((p) => p.code === 'PT' && p.version === ptVersion)).toBe(true);
    expect(filtered.some((p) => p.code === 'LWF')).toBe(false);

    // Payroll asks for all packs: the tenant LWF override must still be there,
    // not replaced by the platform-only list cached from the filtered read.
    const all = await service.effective(tenantId);
    const lwf = all.find((p) => p.code === 'LWF' && p.state === 'MH' && p.version === lwfVersion);
    expect(lwf?.version).toBe(lwfVersion);
    expect(all.some((p) => p.code === 'PT' && p.state === 'MH' && p.version === ptVersion)).toBe(true);

    // State-filtered request then another state must not poison the cache.
    const ka = await service.effective(tenantId, { code: 'PT', state: 'KA' });
    expect(ka.every((p) => p.code === 'PT' && p.state === 'KA')).toBe(true);
    const mh = await service.effective(tenantId, { code: 'PT', state: 'MH' });
    expect(mh.some((p) => p.version === ptVersion)).toBe(true);
    expect(mh.every((p) => p.code === 'PT' && p.state === 'MH')).toBe(true);
  });

  it('approve invalidates the cache and the newly published pack is visible immediately', async () => {
    // Prime the cache before proposing/publishing.
    await service.effective(tenantId);
    const version = `tenant-approved-${Date.now()}`;
    const proposed = await service.propose(
      tenantId,
      '00000000-0000-4000-8000-000000000001',
      {
      code: 'PT',
      state: 'MH',
      localBody: null,
      version,
      effectiveFrom: '2028-04-01',
      effectiveTo: '2028-12-31',
        payload: ptPayload,
    });
    // Still a draft: version is not effective yet.
    const beforeApprove = await service.effective(tenantId);
    expect(beforeApprove.some((p) => p.version === version)).toBe(false);

    await service.approve(tenantId, proposed.requestId, '00000000-0000-4000-8000-000000000002');
    const afterApprove = await service.effective(tenantId);
    expect(afterApprove.some((p) => p.version === version)).toBe(true);

    // Public invalidate drops the cached entry (e.g. for out-of-band status changes).
    await owner.query(`UPDATE rule_packs SET status = 'RETIRED' WHERE tenant_id = $1 AND version = $2`, [
      tenantId,
      version,
    ]);
    service.invalidate(tenantId);
    const afterInvalidate = await service.effective(tenantId);
    expect(afterInvalidate.some((p) => p.version === version)).toBe(false);
  });

  it('bounds the tenant cache to 512 entries in insertion order (LRU)', () => {
    const cache = (service as any).packCache as Map<string, unknown>;
    cache.clear();
    const tenantIds = Array.from(
      { length: 600 },
      (_, i) => `00000000-0000-4000-8000-${String(i + 1).padStart(12, '0')}`,
    );
    for (const id of tenantIds) {
      (service as any).writeCache(id, []);
    }
    expect(cache.size).toBeLessThanOrEqual(512);
    expect(cache.size).toBe(512);
    expect(cache.has(tenantIds[0]!)).toBe(false);
    expect(cache.has(tenantIds[599]!)).toBe(true);
    cache.clear();
  });
});
