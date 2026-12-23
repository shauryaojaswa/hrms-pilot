/**
 * ATTENDANCE REGISTER EXPORT: REAL MARKS AND HONEST COVERAGE.
 *
 * A day on the sheet gets its mark; a day with no row on the sheet is BLANK
 * and counted in `unmarkedDays` — never defaulted to present. Proves JSON and
 * XLSX output, role checks, tenant isolation and audit.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { NestFactory } from '@nestjs/core';
import type { INestApplication } from '@nestjs/common';
import express from 'express';
import pg from 'pg';
import readXlsxFile from 'read-excel-file/node';
import { AppModule } from '../src/app.module.js';
import { testUserId } from './test-ids.js';

const OWNER_URL =
  process.env.DATABASE_URL ?? 'postgres://postgres:hrms_dev_only@localhost:55432/hrms';
const owner = new pg.Client({ connectionString: OWNER_URL });

let app: INestApplication;
let baseUrl: string;
let tenantA: string;
let tenantB: string;
let userA: string;
let locationId: string;

async function call(
  path: string,
  opts: { tenantId?: string; roles?: string[] } = {},
): Promise<{ status: number; json: any; buffer: Buffer }> {
  const response = await fetch(`${baseUrl}${path}`, {
    headers: {
      'x-tenant-id': opts.tenantId ?? tenantA,
      'x-user-id': userA,
      'x-roles': (opts.roles ?? ['payroll.view', 'payroll.export']).join(','),
    },
  });
  const buffer = Buffer.from(await response.arrayBuffer());
  const type = response.headers.get('content-type') ?? '';
  return {
    status: response.status,
    json: type.includes('json') ? JSON.parse(buffer.toString('utf8')) : null,
    buffer,
  };
}

beforeAll(async () => {
  await owner.connect();
  tenantA = (await owner.query(`SELECT provision_tenant($1) AS id`, [`it_areg_a_${Date.now()}`])).rows[0].id;
  tenantB = (await owner.query(`SELECT provision_tenant($1) AS id`, [`it_areg_b_${Date.now()}`])).rows[0].id;
  userA = testUserId(tenantA, 1);
  const entity = (
    await owner.query(`INSERT INTO legal_entities (tenant_id, name) VALUES ($1, 'Reg Ltd') RETURNING id`, [tenantA])
  ).rows[0].id;
  locationId = (
    await owner.query(
      `INSERT INTO work_locations (tenant_id, entity_id, name, state_code) VALUES ($1, $2, 'Pune', 'MH') RETURNING id`,
      [tenantA, entity],
    )
  ).rows[0].id;
  // Employee A joined 2026-11-01: 3 days on sheet (1, 2 present; 5 weekly off) -> 2 unmarked of 30.
  // Employee B joined 2026-11-28: only 28 and 29 on sheet (2 days) -> 3 expected (28,29,30), 1 unmarked.
  for (const [code, join] of [['REG-A', '2026-11-01'], ['REG-B', '2026-11-28']] as const) {
    const emp = (
      await owner.query(
        `INSERT INTO employees (tenant_id, employee_code, full_name, date_of_birth, gender, date_of_joining, location_id)
         VALUES ($1, $2, $3, '1990-01-01', 'FEMALE', $4, $5) RETURNING id`,
        [tenantA, code, `Reg ${code}`, join, locationId],
      )
    ).rows[0].id;
    const days: Array<[number, string]> =
      code === 'REG-A'
        ? [[1, 'PRESENT'], [2, 'PRESENT'], [5, 'WEEKLY_OFF']]
        : [[28, 'PRESENT'], [29, 'ABSENT']];
    for (const [day, status] of days) {
      await owner.query(
        `INSERT INTO attendance_days (tenant_id, employee_id, day_date, status, worked_minutes, ot_minutes, computed_version)
         VALUES ($1, $2, $3, $4, 480, 0, 'test')`,
        [tenantA, emp, `2026-11-${String(day).padStart(2, '0')}`, status],
      );
    }
  }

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

describe('attendance register export', () => {
  it('marks stored days and counts unmarked days without inventing them', async () => {
    const res = await call('/v1/attendance/register?period=2026-11');
    expect(res.status, JSON.stringify(res.json)).toBe(200);
    const rows = res.json.rows;
    const a = rows.find((r: any) => r.employeeCode === 'REG-A');
    const b = rows.find((r: any) => r.employeeCode === 'REG-B');
    expect(a.d_01).toBe('P');
    expect(a.d_05).toBe('WO');
    expect(a.d_03).toBe(''); // never defaulted to P!
    expect(a.expectedDays).toBe(30);
    expect(a.markedDays).toBe(3);
    expect(a.unmarkedDays).toBe(27);

    expect(b.expectedDays).toBe(3);
    expect(b.markedDays).toBe(2);
    expect(b.unmarkedDays).toBe(1);
    expect(b.d_28).toBe('P');
    expect(b.d_29).toBe('A');
  });

  it('exports a real XLSX with day columns and coverage columns, and audits it', async () => {
    const res = await call('/v1/attendance/register?period=2026-11&format=xlsx');
    expect(res.status).toBe(200);
    const sheets = await readXlsxFile(res.buffer);
    const table = sheets.find((s) => s.sheet !== 'About')!;
    expect(table.data[0]).toContain('Employee code');
    expect(table.data[0]).toContain('Unmarked');
    // Two employees + header.
    expect(table.data.length).toBe(3);

    const audited = await owner.query(
      `SELECT count(*)::int AS c FROM audit_log WHERE tenant_id = $1 AND action = 'attendance.register_exported'`,
      [tenantA],
    );
    expect(audited.rows[0].c).toBeGreaterThanOrEqual(2);
  });

  it('checks roles, validates period and is tenant-scoped', async () => {
    const noRole = await call('/v1/attendance/register?period=2026-11', { roles: ['hr.view'] });
    expect(noRole.status).toBe(403);
    const badPeriod = await call('/v1/attendance/register?period=nonsense');
    expect(badPeriod.status).toBe(400);
    const otherTenant = await call('/v1/attendance/register?period=2026-11', { tenantId: tenantB });
    expect(otherTenant.status).toBe(200);
    expect(otherTenant.json.rows).toEqual([]);
  });
});
