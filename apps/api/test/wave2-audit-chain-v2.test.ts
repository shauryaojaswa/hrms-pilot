/**
 * Wave 2 — audit chain v2 preimage, mixed v1/v2 verification, timezone
 * independence, PII redaction and bounded-memory batched verify. Real Postgres.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import pg from 'pg';
import { DatabaseService } from '../src/db/database.service.js';
import { AuditService, AUDIT_VERIFY_BATCH_SIZE } from '../src/audit/audit.service.js';
import {
  AUDIT_MAX_ARRAY_ENTRIES,
  AUDIT_MAX_DEPTH,
  AUDIT_MAX_STRING_LENGTH,
  AUDIT_REDACTED,
  AUDIT_TRUNCATED_MARKER,
  sanitizeAuditPayload,
  writeAuditLog,
} from '../src/audit/audit-log.js';

const OWNER_URL =
  process.env.DATABASE_URL ?? 'postgres://postgres:hrms_dev_only@localhost:55432/hrms';

const owner = new pg.Client({ connectionString: OWNER_URL });
let db: DatabaseService;
let audit: AuditService;
let tenantEmpty: string;
let tenantA: string;
let tenantTz: string;
let tenantBulk: string;

beforeAll(async () => {
  await owner.connect();
  tenantEmpty = (await owner.query(`SELECT provision_tenant('it_wave2_audit_empty') AS id`)).rows[0].id;
  tenantA = (await owner.query(`SELECT provision_tenant('it_wave2_audit_a') AS id`)).rows[0].id;
  tenantTz = (await owner.query(`SELECT provision_tenant('it_wave2_audit_tz') AS id`)).rows[0].id;
  tenantBulk = (await owner.query(`SELECT provision_tenant('it_wave2_audit_bulk') AS id`)).rows[0].id;
  db = new DatabaseService();
  audit = new AuditService(db);
}, 60_000);

afterAll(async () => {
  await db?.onModuleDestroy().catch(() => undefined);
  for (const t of [tenantEmpty, tenantA, tenantTz, tenantBulk]) {
    await owner.query('SELECT purge_tenant($1)', [t]).catch(() => undefined);
  }
  await owner.end();
}, 120_000);

describe('audit chain v2', () => {
  it('verifies an empty chain with zero checked rows', async () => {
    const result = await audit.verify(tenantEmpty);
    expect(result).toEqual({
      ok: true,
      checked: 0,
      firstBreak: null,
      verifiedThroughId: null,
    });
  });

  it('mixes legacy v1 rows and new v2 rows in one chain and verifies both', async () => {
    // Legacy v1 rows written directly without hash_version.
    await owner.query(
      `INSERT INTO audit_log (tenant_id, actor_id, action, entity, entity_id, after)
       VALUES ($1, NULL, 'legacy.one', 'employee', 'e1', '{"a":1}'::jsonb),
              ($1, NULL, 'legacy.two', 'employee', 'e2', NULL)`,
      [tenantA],
    );
    await db.withTenant(tenantA, (client) =>
      writeAuditLog(client, {
        tenantId: tenantA,
        actorId: null,
        action: 'v2.one',
        entity: 'employee',
        entityId: 'e3',
        before: { old: true },
        after: { new: true },
      }),
    );
    await db.withTenant(tenantA, (client) =>
      writeAuditLog(client, {
        tenantId: tenantA,
        actorId: null,
        action: 'v2.two',
        entity: 'employee',
        entityId: null,
        after: { note: 'null entity id is distinct from empty string' },
      }),
    );
    await owner.query(
      `INSERT INTO audit_log (tenant_id, actor_id, action, entity, entity_id, after)
       VALUES ($1, NULL, 'legacy.three', 'employee', '', '{}'::jsonb)`,
      [tenantA],
    );

    const versions = await owner.query<{ hash_version: number }>(
      `SELECT hash_version FROM audit_log WHERE tenant_id = $1 ORDER BY id`,
      [tenantA],
    );
    expect(versions.rows.map((r) => r.hash_version)).toEqual([1, 1, 2, 2, 1]);

    const verified = await audit.verify(tenantA);
    expect(verified.ok).toBe(true);
    expect(verified.checked).toBe(5);
    expect(verified.firstBreak).toBeNull();
    expect(verified.verifiedThroughId).toBeTruthy();

    // v2 delimiter-shift preimages are distinct (injective encoding).
    const shifted = await owner.query<{ h1: string; h2: string }>(
      `SELECT audit_entry_hash_for_row(2, NULL, $1::uuid, NULL, 'a|b', 'c', NULL, NULL, NULL, '2026-01-01T00:00:00Z'::timestamptz) AS h1,
              audit_entry_hash_for_row(2, NULL, $1::uuid, NULL, 'a', 'b|c', NULL, NULL, NULL, '2026-01-01T00:00:00Z'::timestamptz) AS h2`,
      [tenantA],
    );
    expect(shifted.rows[0]!.h1).not.toBe(shifted.rows[0]!.h2);

    // NULL and empty-string entity_id are distinct preimages too.
    const nullVsEmpty = await owner.query<{ h1: string; h2: string }>(
      `SELECT audit_entry_hash_for_row(2, NULL, $1::uuid, NULL, 'a', 'c', NULL, NULL, NULL, '2026-01-01T00:00:00Z'::timestamptz) AS h1,
              audit_entry_hash_for_row(2, NULL, $1::uuid, NULL, 'a', 'c', '', NULL, NULL, '2026-01-01T00:00:00Z'::timestamptz) AS h2`,
      [tenantA],
    );
    expect(nullVsEmpty.rows[0]!.h1).not.toBe(nullVsEmpty.rows[0]!.h2);
  });

  it('v2 hashes are independent of the session TimeZone', async () => {
    await db.withTenant(tenantTz, async (client) => {
      await client.query(`SET LOCAL TimeZone = 'Pacific/Kiritimati'`);
      await writeAuditLog(client, {
        tenantId: tenantTz,
        actorId: null,
        action: 'tz.kiritimati',
        entity: 'employee',
        entityId: 'tz-1',
        after: { tz: '+14' },
      });
    });
    await db.withTenant(tenantTz, async (client) => {
      await client.query(`SET LOCAL TimeZone = 'America/Adak'`);
      await writeAuditLog(client, {
        tenantId: tenantTz,
        actorId: null,
        action: 'tz.adak',
        entity: 'employee',
        entityId: 'tz-2',
        after: { tz: '-10' },
      });
    });

    const verified = await audit.verify(tenantTz);
    expect(verified.ok).toBe(true);
    expect(verified.checked).toBe(2);
  });

  it('sanitizes PII/sensitive keys and bounds depth/arrays/strings before storing', async () => {
    const canaries = {
      pan: 'ABCDE1234F',
      aadhaar: '123412341234',
      account: '123456789012',
      password: 'Pl4intextPassword!',
      token: 'tok-secret-canary',
      secret: 'client-secret-canary',
      otp: '654321',
    };
    await db.withTenant(tenantA, (client) =>
      writeAuditLog(client, {
        tenantId: tenantA,
        actorId: null,
        action: 'wave2.pii.test',
        entity: 'bank_account',
        entityId: 'pii-1',
        before: {
          pan: canaries.pan,
          aadhaar_number: canaries.aadhaar,
          accountNumber: canaries.account,
          nested: { password: canaries.password, csrfToken: canaries.token, safe: 'keep-me' },
          accountNumberMasked: '****9012',
        },
        after: {
          client_secret: canaries.secret,
          upiPin: '1234',
          otp: canaries.otp,
          note: 'visible audit metadata',
          deep: (() => {
            let v: unknown = 'leaf';
            for (let i = 0; i < 25; i += 1) v = { a: v };
            return v;
          })(),
          long: 'z'.repeat(AUDIT_MAX_STRING_LENGTH + 50),
          many: Array.from({ length: AUDIT_MAX_ARRAY_ENTRIES + 20 }, (_, i) => i),
        },
      }),
    );

    const row = await owner.query<{ before_text: string; after_text: string; hash_version: number }>(
      `SELECT before::text AS before_text, after::text AS after_text, hash_version
         FROM audit_log
        WHERE tenant_id = $1 AND action = 'wave2.pii.test'`,
      [tenantA],
    );
    expect(row.rows[0]!.hash_version).toBe(2);
    const stored = row.rows[0]!.before_text + '\n' + row.rows[0]!.after_text;
    for (const canary of Object.values(canaries)) {
      expect(stored).not.toContain(canary);
    }
    expect(stored).toContain(AUDIT_REDACTED);
    expect(stored).toContain('keep-me');
    expect(stored).toContain('****9012');
    expect(stored).toContain('visible audit metadata');
    expect(stored).toContain(AUDIT_TRUNCATED_MARKER);
    expect(stored).toContain('_truncated');
    expect(stored).toContain('depth');

    const after = JSON.parse(row.rows[0]!.after_text);
    expect(after.many.length).toBe(AUDIT_MAX_ARRAY_ENTRIES);
    expect(after.long.length).toBeLessThanOrEqual(AUDIT_MAX_STRING_LENGTH + AUDIT_TRUNCATED_MARKER.length);

    const verified = await audit.verify(tenantA);
    expect(verified.ok).toBe(true);
  });

  it('sanitizeAuditPayload handles depth, cycles, UTF-16 surrogate boundaries and key normalization', () => {
    let deep: unknown = 'leaf';
    for (let i = 0; i < AUDIT_MAX_DEPTH + 5; i += 1) deep = { wrap: deep };
    const deepOut = JSON.stringify(sanitizeAuditPayload(deep));
    expect(deepOut).toContain('"_truncated":"depth"');

    const cyclic: Record<string, unknown> = { safe: 'x' };
    cyclic.self = cyclic;
    expect(JSON.stringify(sanitizeAuditPayload(cyclic))).toContain('"_truncated":"cycle"');

    // Cutting at 32768 code units must not leave a lone high surrogate.
    const boundary = 'a'.repeat(AUDIT_MAX_STRING_LENGTH - 1) + '😀' + 'tail';
    const capped = sanitizeAuditPayload({ boundary }) as { boundary: string };
    expect(capped.boundary.endsWith(AUDIT_TRUNCATED_MARKER)).toBe(true);
    expect(capped.boundary.length).toBeLessThanOrEqual(
      AUDIT_MAX_STRING_LENGTH + AUDIT_TRUNCATED_MARKER.length,
    );
    // Last code unit before the marker must not be a dangling high surrogate.
    const beforeMarker = capped.boundary.slice(0, -AUDIT_TRUNCATED_MARKER.length);
    const lastCode = beforeMarker.charCodeAt(beforeMarker.length - 1);
    expect(lastCode >= 0xd800 && lastCode <= 0xdbff).toBe(false);

    const keys = sanitizeAuditPayload({
      ACCESS_TOKEN: 'x',
      refresh_token: 'y',
      'client-secret': 'z', // hyphen is not stripped by the documented normalization
      passwordHash: 'h',
      bank_account_number: 'n',
      upi_pin: 'p',
      cvv: '123',
      safeField: 'ok',
    }) as Record<string, unknown>;
    for (const key of ['ACCESS_TOKEN', 'refresh_token', 'client-secret', 'passwordHash', 'bank_account_number', 'upi_pin', 'cvv']) {
      expect(keys[key], key).toBe(AUDIT_REDACTED);
    }
    expect(keys.safeField).toBe('ok');
  });

  it('verifies 20,050 synthetic v2 rows in bounded memory with keyset batches', async () => {
    // One multi-row INSERT; the trigger chains all rows in order.
    await owner.query(
      `INSERT INTO audit_log (tenant_id, actor_id, action, entity, entity_id, after, hash_version)
       SELECT $1, NULL, 'wave2.bulk', 'bulk', 'bulk-' || g::text, jsonb_build_object('i', g), 2
         FROM generate_series(1, 20050) AS g`,
      [tenantBulk],
    );
    const count = await owner.query<{ n: number }>(
      `SELECT count(*)::int AS n FROM audit_log WHERE tenant_id = $1`,
      [tenantBulk],
    );
    expect(count.rows[0]!.n).toBe(20050);
    expect(AUDIT_VERIFY_BATCH_SIZE).toBeLessThanOrEqual(5000);

    if (typeof (global as any).gc === 'function') (global as any).gc();
    const heapBefore = process.memoryUsage().heapUsed;
    let peak = heapBefore;
    const verified = await audit.verify(tenantBulk);
    peak = Math.max(peak, process.memoryUsage().heapUsed);
    if (typeof (global as any).gc === 'function') (global as any).gc();
    const heapAfter = process.memoryUsage().heapUsed;

    expect(verified.ok).toBe(true);
    expect(verified.checked).toBe(20050);
    expect(verified.firstBreak).toBeNull();
    expect(verified.verifiedThroughId).toBeTruthy();
    // Bounded memory: batches are 5,000 lightweight rows and before/after are
    // hashed inside SQL, so verify must not materialize the full trail in JS.
    expect(peak - heapBefore).toBeLessThan(150 * 1024 * 1024);
    expect(heapAfter - heapBefore).toBeLessThan(150 * 1024 * 1024);
  }, 180_000);
});
