/**
 * The whole chain over HTTP: reference data → employee → salary version →
 * attendance → payroll run → statements. If this passes, a payroll manager can
 * do the month end to end through the API.
 *
 * Requires: docker compose -f db/docker-compose.yml up -d && npm run db:migrate
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { NestFactory } from '@nestjs/core';
import type { INestApplication } from '@nestjs/common';
import pg from 'pg';
import { AppModule } from '../src/app.module.js';
import { testUserId } from './test-ids.js';

const OWNER_URL =
  process.env.DATABASE_URL ?? 'postgres://postgres:hrms_dev_only@localhost:55432/hrms';
let USER: string;

const owner = new pg.Client({ connectionString: OWNER_URL });
let app: INestApplication;
let baseUrl: string;
let tenantId: string;
let entityId: string;
let locationId: string;
let employeeId: string;

async function call(
  path: string,
  options: { method?: string; body?: unknown; roles?: string[] } = {},
): Promise<{ status: number; json: any }> {
  const headers: Record<string, string> = { 'content-type': 'application/json' };
  headers['x-tenant-id'] = tenantId;
  headers['x-user-id'] = USER;
  headers['x-roles'] = (options.roles ?? ['hr.write', 'hr.view', 'payroll.run', 'payroll.view']).join(',');
  const response = await fetch(`${baseUrl}${path}`, {
    method: options.method ?? 'GET',
    headers,
    body: options.body === undefined ? undefined : JSON.stringify(options.body),
  });
  const text = await response.text();
  return { status: response.status, json: text.length > 0 ? JSON.parse(text) : null };
}

beforeAll(async () => {
  await owner.connect();
  tenantId = (await owner.query(`SELECT provision_tenant('it_flow_tenant') AS id`)).rows[0].id;
  // This file's own users, derived from the tenant: no two test files claim
  // the same id, so they cannot quietly interfere with each other.
  USER = testUserId(tenantId, 1);
  app = await NestFactory.create(AppModule, { logger: ['error'] });
  await app.listen(0);
  const address = app.getHttpServer().address();
  baseUrl = `http://127.0.0.1:${address.port}`;
}, 60_000);

afterAll(async () => {
  await app?.close();
  await owner.query('SELECT purge_tenant($1)', [tenantId]);
  await owner.end();
}, 60_000);

describe('month end over the API', () => {
  it('creates the legal entity and a Maharashtra work location', async () => {
    const entity = await call('/v1/legal-entities', {
      method: 'POST',
      body: { name: 'Flow Test Pvt Ltd', pan: 'AAACT1234F', pfCode: 'MH/BOM/12345' },
    });
    expect(entity.status).toBe(201);
    entityId = entity.json.id;

    const location = await call('/v1/work-locations', {
      method: 'POST',
      body: { entityId, name: 'Mumbai Office', stateCode: 'MH' },
    });
    expect(location.status).toBe(201);
    locationId = location.json.id;
  });

  it('rejects a work location with a bad state code', async () => {
    const response = await call('/v1/work-locations', {
      method: 'POST',
      body: { entityId, name: 'Nowhere', stateCode: 'Maharashtra' },
    });
    expect(response.status).toBe(400);
  });

  it('creates an employee with a bank account (number never returned in full)', async () => {
    const response = await call('/v1/employees', {
      method: 'POST',
      body: {
        employeeCode: 'FLOW-E1',
        fullName: 'Flow Test Employee',
        dateOfBirth: '1990-05-15',
        gender: 'FEMALE',
        dateOfJoining: '2022-01-10',
        status: 'ACTIVE',
        locationId,
        statutoryFlags: { pf: true, pfEps: true, esi: false, bonusDaysWorkedInYear: 250 },
        bankAccounts: [
          {
            accountHolder: 'Flow Test Employee',
            accountNumber: '123456789012',
            ifsc: 'HDFC0001234',
            bankName: 'HDFC Bank',
            isPrimary: true,
          },
        ],
      },
    });
    expect(response.status).toBe(201);
    employeeId = response.json.id;

    const detail = await call(`/v1/employees/${employeeId}`);
    expect(detail.status).toBe(200);
    expect(JSON.stringify(detail.json)).not.toContain('123456789012');
    expect(JSON.stringify(detail.json)).toContain('12');
  });

  it('opens a salary version (paise as integer strings)', async () => {
    const response = await call(`/v1/employees/${employeeId}/salary-versions`, {
      method: 'POST',
      body: {
        ctcPaise: '2400000',
        validFrom: '2026-01-01',
        components: {
          components: [
            {
              code: 'BASIC',
              name: 'Basic',
              kind: 'EARNING',
              source: 'FIXED',
              rounding: 'PAISE_HALF_UP',
              prorate: true,
              balancing: false,
              character: 'BASIC',
              exemptUnder: 'NONE',
            },
            {
              code: 'SPECIAL_ALLOWANCE',
              name: 'Special Allowance',
              kind: 'EARNING',
              source: 'FIXED',
              rounding: 'PAISE_HALF_UP',
              prorate: true,
              balancing: false,
              character: 'SPECIAL_ALLOWANCE',
              exemptUnder: 'NONE',
            },
          ],
          monthly: { BASIC: '1500000', SPECIAL_ALLOWANCE: '900000' },
        },
      },
    });
    expect(response.status, JSON.stringify(response.json)).toBe(201);
    expect(response.json.id).toBeTruthy();
  });

  it('rejects a salary version with a rupees/paise mix-up', async () => {
    const response = await call(`/v1/employees/${employeeId}/salary-versions`, {
      method: 'POST',
      body: {
        ctcPaise: '24000.00',
        validFrom: '2026-02-01',
        components: {
          components: [
            {
              code: 'BASIC',
              name: 'Basic',
              kind: 'EARNING',
              source: 'FIXED',
              rounding: 'PAISE_HALF_UP',
              prorate: true,
              balancing: false,
              character: 'BASIC',
              exemptUnder: 'NONE',
            },
          ],
          monthly: { BASIC: '24000' },
        },
      },
    });
    expect(response.status).toBe(400);
  });

  it('writes the November attendance', async () => {
    const days = Array.from({ length: 30 }, (_, index) => ({
      employeeId,
      date: `2026-11-${String(index + 1).padStart(2, '0')}`,
      status: index < 22 ? 'PRESENT' : 'WEEKLY_OFF',
      workedMinutes: index < 22 ? 480 : 0,
      otMinutes: 0,
    }));
    const response = await call('/v1/attendance/days', { method: 'POST', body: { days } });
    expect(response.status).toBe(201);
    expect(response.json.written).toBe(30);

    const sheet = await call(
      `/v1/attendance/sheet?employeeId=${employeeId}&periodStart=2026-11-01&periodEnd=2026-11-30`,
    );
    expect(sheet.status).toBe(200);
    expect(sheet.json.summary.presentDays).toBe(22);
    expect(sheet.json.summary.weeklyOffDays).toBe(8);
  });

  it('rejects an attendance status outside the engine vocabulary', async () => {
    const response = await call('/v1/attendance/days', {
      method: 'POST',
      body: {
        days: [{ employeeId, date: '2026-11-30', status: 'ON_LEAVE', workedMinutes: 0, otMinutes: 0 }],
      },
    });
    expect(response.status).toBe(400);
  });

  it('runs payroll for the month and writes the money', async () => {
    const response = await call('/v1/payroll/runs?sync=true', {
      method: 'POST',
      roles: ['payroll.run', 'payroll.view'],
      body: {
        period: { periodStart: '2026-11-01', periodEnd: '2026-11-30', financialYear: '2026-27' },
        employeeIds: [employeeId],
        entityId,
      },
    });
    expect(response.status, JSON.stringify(response.json)).toBe(201);
    expect(response.json.employeeCount).toBe(1);
    expect(response.json.totalGrossPaise).toBe('2400000');

    const detail = await call(`/v1/payroll/runs/${response.json.runId}`, {
      roles: ['payroll.view'],
    });
    expect(detail.status).toBe(200);
    const pt = detail.json.lines.find((line: any) => line.component_code === 'PT');
    // Maharashtra: a woman earning ≤ ₹25,000 pays no professional tax — the
    // pack is gender-aware, and this is the rule the engine must apply.
    expect(Number(pt.amount_paisa)).toBe(0);

    const statement = detail.json.statements[0];
    expect(Number(statement.net_paisa)).toBe(
      Number(statement.gross_paisa) - Number(statement.deductions_paisa),
    );
  });
});
