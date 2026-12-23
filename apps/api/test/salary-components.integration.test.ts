/**
 * The per-company salary component catalogue, end to end against Postgres.
 *
 * Written for migration 0086; it is run after the migration is applied.
 *
 * Proves:
 *   - a tenant is seeded with the starter catalogue on its first read;
 *   - a custom FORMULA component that references a starter code is accepted;
 *   - a second POST of an existing code is a 409 (versions go through PATCH);
 *   - a circular formula is refused at save time (400), and nothing is written;
 *   - a PATCH creates a SECOND version row and closes the first one's
 *     valid_to - history is not edited in place;
 *   - GET on an earlier onDate still returns the old version;
 *   - a second tenant sees none of the first tenant's catalogue;
 *   - a caller without hr.write is refused (403);
 *   - AppModule boots with SalaryComponentsModule wired in.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { NestFactory } from '@nestjs/core';
import type { INestApplication } from '@nestjs/common';
import express from 'express';
import pg from 'pg';
import { AppModule } from '../src/app.module.js';
import {
  SalaryComponentsService,
  STARTER_SALARY_COMPONENTS,
} from '../src/salary-components/salary-components.service.js';
import { testUserId } from './test-ids.js';

const OWNER_URL =
  process.env.DATABASE_URL ?? 'postgres://postgres:hrms_dev_only@localhost:55432/hrms';
const owner = new pg.Client({ connectionString: OWNER_URL });

let app: INestApplication;
let baseUrl: string;
let tenantA: string;
let tenantB: string;
let userA: string;
let userB: string;
let travelBonusId: string;

interface CallOptions {
  method?: string;
  body?: unknown;
  tenantId?: string;
  userId?: string;
  roles?: string[];
  headers?: Record<string, string>;
}

async function call(
  path: string,
  opts: CallOptions = {},
): Promise<{ status: number; json: any; text: string }> {
  const response = await fetch(`${baseUrl}${path}`, {
    method: opts.method ?? 'GET',
    headers: {
      'content-type': 'application/json',
      'x-tenant-id': opts.tenantId ?? tenantA,
      'x-user-id': opts.userId ?? userA,
      'x-roles': (opts.roles ?? ['hr.view', 'hr.write']).join(','),
      ...(opts.headers ?? {}),
    },
    body: opts.body === undefined ? undefined : JSON.stringify(opts.body),
  });
  const text = await response.text();
  let json: any = null;
  try {
    json = text ? JSON.parse(text) : null;
  } catch {
    json = null;
  }
  return { status: response.status, json, text };
}

/** The message of a refusal, whichever layer produced it. */
function errorText(res: { json: any; text: string }): string {
  return String(res.json?.message ?? res.json?.error ?? res.text ?? '');
}

/** A date column as YYYY-MM-DD, whether pg parsed it or not. */
function ymd(value: unknown): string {
  if (value instanceof Date) {
    return `${value.getFullYear()}-${String(value.getMonth() + 1).padStart(2, '0')}-${String(value.getDate()).padStart(2, '0')}`;
  }
  return String(value).slice(0, 10);
}

const TRAVEL_BONUS = {
  code: 'TRAVEL_BONUS',
  label: 'Travel bonus',
  kind: 'EARNING',
  source: 'FORMULA',
  formula: 'round(BASIC * 0.1)',
  rounding: 'PAISE_HALF_UP',
  prorate: true,
  balancing: false,
  character: 'SPECIAL_ALLOWANCE',
  exemptUnder: 'NONE',
  sortOrder: 500,
  validFrom: '2026-01-01',
};

beforeAll(async () => {
  await owner.connect();
  tenantA = (await owner.query(`SELECT provision_tenant($1) AS id`, [`it_sc_a_${Date.now()}`])).rows[0].id;
  tenantB = (await owner.query(`SELECT provision_tenant($1) AS id`, [`it_sc_b_${Date.now()}`])).rows[0].id;
  userA = testUserId(tenantA, 1);
  userB = testUserId(tenantB, 1);

  app = await NestFactory.create(AppModule, { logger: ['error'] });
  app.use(express.json({ limit: '1mb' }));
  await app.listen(0);
  const address = app.getHttpServer().address();
  baseUrl = `http://127.0.0.1:${address.port}`;
}, 60_000);

afterAll(async () => {
  await app?.close();
  await owner.query('SELECT purge_tenant($1)', [tenantA]).catch(() => undefined);
  await owner.query('SELECT purge_tenant($1)', [tenantB]).catch(() => undefined);
  await owner.end();
}, 60_000);

describe('salary component catalogue', () => {
  it('boots with SalaryComponentsModule wired into AppModule', () => {
    expect(app.get(SalaryComponentsService)).toBeTruthy();
  });

  it('seeds the starter catalogue on the first read', async () => {
    const res = await call('/v1/salary-components');
    expect(res.status, res.text).toBe(200);
    expect(res.json.items).toHaveLength(STARTER_SALARY_COMPONENTS.length);
    const codes = res.json.items.map((component: any) => component.code);
    for (const seed of STARTER_SALARY_COMPONENTS) expect(codes).toContain(seed.code);
    // Every starter is effective from the beginning of the catalogue.
    expect(res.json.items.every((component: any) => component.validFrom === '2020-01-01')).toBe(true);
    // The API shape carries ComponentDef's `character`, not the column name.
    const basic = res.json.items.find((component: any) => component.code === 'BASIC');
    expect(basic.character).toBe('BASIC');
    expect(basic.wage_character).toBeUndefined();
    expect(basic.source).toBe('FIXED');
  });

  it('adds a custom formula component that references BASIC, and refuses a duplicate code', async () => {
    const created = await call('/v1/salary-components', { method: 'POST', body: TRAVEL_BONUS });
    expect(created.status, created.text).toBe(201);
    expect(created.json.code).toBe('TRAVEL_BONUS');
    expect(created.json.source).toBe('FORMULA');
    expect(created.json.formula).toBe('round(BASIC * 0.1)');
    travelBonusId = created.json.id;
    expect(travelBonusId).toBeTruthy();

    // A second POST of the same code is a conflict: the next change is a PATCH.
    const duplicate = await call('/v1/salary-components', {
      method: 'POST',
      body: { ...TRAVEL_BONUS, label: 'Travel bonus again' },
    });
    expect(duplicate.status).toBe(409);
    expect(errorText(duplicate)).toMatch(/PATCH/);
  });

  it('refuses a formula that names an unknown code', async () => {
    const res = await call('/v1/salary-components', {
      method: 'POST',
      body: { ...TRAVEL_BONUS, code: 'MYSTERY', formula: 'BASIC + NEVEER_EXISTS' },
    });
    expect(res.status).toBe(400);
    expect(errorText(res)).toMatch(/unknown identifier/);
  });

  it('refuses a circular formula at save time and writes nothing', async () => {
    const before = await owner.query(
      `SELECT count(*)::int AS n FROM salary_components WHERE tenant_id = $1 AND code = 'BASIC'`,
      [tenantA],
    );
    // TRAVEL_BONUS reads BASIC; making BASIC read TRAVEL_BONUS closes a cycle.
    const cycle = await call('/v1/salary-components/BASIC', {
      method: 'PATCH',
      body: { source: 'FORMULA', formula: 'TRAVEL_BONUS', validFrom: '2026-02-01' },
    });
    expect(cycle.status).toBe(400);
    expect(errorText(cycle)).toMatch(/Circular/);
    const after = await owner.query(
      `SELECT count(*)::int AS n FROM salary_components WHERE tenant_id = $1 AND code = 'BASIC'`,
      [tenantA],
    );
    expect(after.rows[0].n).toBe(before.rows[0].n);
  });

  it('PATCH creates a second version and closes the first one', async () => {
    const patched = await call('/v1/salary-components/TRAVEL_BONUS', {
      method: 'PATCH',
      body: {
        label: 'Travel bonus revised',
        formula: 'round(BASIC * 0.2)',
        validFrom: '2026-06-01',
      },
    });
    expect(patched.status, patched.text).toBe(200);
    expect(patched.json.code).toBe('TRAVEL_BONUS');
    expect(patched.json.id).not.toBe(travelBonusId);
    expect(patched.json.label).toBe('Travel bonus revised');

    const history = await owner.query(
      `SELECT id, valid_from, valid_to FROM salary_components
        WHERE tenant_id = $1 AND code = 'TRAVEL_BONUS'
        ORDER BY valid_from`,
      [tenantA],
    );
    expect(history.rows).toHaveLength(2);
    // The first version was CLOSED, not edited: its values are still there.
    expect(ymd(history.rows[0].valid_from)).toBe('2026-01-01');
    expect(ymd(history.rows[0].valid_to)).toBe('2026-05-31');
    expect(history.rows[0].id).toBe(travelBonusId);
    expect(ymd(history.rows[1].valid_from)).toBe('2026-06-01');
    expect(history.rows[1].valid_to).toBeNull();
  });

  it('GET on an earlier onDate returns the old version', async () => {
    const earlier = await call('/v1/salary-components?onDate=2026-02-01');
    expect(earlier.status, earlier.text).toBe(200);
    const oldVersion = earlier.json.items.find((component: any) => component.code === 'TRAVEL_BONUS');
    expect(oldVersion.label).toBe('Travel bonus');
    expect(oldVersion.formula).toBe('round(BASIC * 0.1)');

    const later = await call('/v1/salary-components?onDate=2026-07-01');
    const newVersion = later.json.items.find((component: any) => component.code === 'TRAVEL_BONUS');
    expect(newVersion.label).toBe('Travel bonus revised');
    expect(newVersion.formula).toBe('round(BASIC * 0.2)');
  });

  it('does not leak the catalogue across tenants', async () => {
    const other = await call('/v1/salary-components', {
      tenantId: tenantB,
      userId: userB,
      roles: ['hr.view'],
    });
    expect(other.status, other.text).toBe(200);
    expect(other.json.items).toHaveLength(STARTER_SALARY_COMPONENTS.length);
    expect(other.json.items.some((component: any) => component.code === 'TRAVEL_BONUS')).toBe(false);
    // Tenant B cannot patch tenant A's component either: it has its own BASIC,
    // but never A's TRAVEL_BONUS.
    const missing = await call('/v1/salary-components/TRAVEL_BONUS', {
      method: 'PATCH',
      tenantId: tenantB,
      userId: userB,
      roles: ['hr.view', 'hr.write'],
      body: { label: 'Stolen', validFrom: '2027-01-01' },
    });
    expect(missing.status).toBe(404);
  });

  it('refuses a caller without hr.write', async () => {
    const res = await call('/v1/salary-components', {
      method: 'POST',
      roles: ['hr.view'],
      body: { ...TRAVEL_BONUS, code: 'NO_ROLE' },
    });
    expect(res.status).toBe(403);
  });
});
