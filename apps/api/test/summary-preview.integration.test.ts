/**
 * SUMMARY ATTENDANCE PREVIEW (O8): Payable Days is a check, never an input,
 * and the preview NEVER writes to attendance_days or creates employees.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { NestFactory } from '@nestjs/core';
import type { INestApplication } from '@nestjs/common';
import express from 'express';
import pg from 'pg';
import writeXlsxFile from 'write-excel-file/node';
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

async function buildXlsx(rows: Array<Array<string | number | null>>): Promise<Buffer> {
  return writeXlsxFile(
    rows.map((row) => row.map((v) => (typeof v === 'number' ? { type: Number, value: v } : { type: String, value: v === null ? '' : String(v) }))),
  ).toBuffer();
}

async function preview(buffer: Buffer, opts: { query?: string; roles?: string[]; tenantId?: string } = {}) {
  const res = await fetch(`${baseUrl}/v1/attendance/summary-preview${opts.query ?? ''}`, {
    method: 'POST',
    headers: {
      'content-type': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
      'x-tenant-id': opts.tenantId ?? tenantA,
      'x-user-id': userA,
      'x-roles': (opts.roles ?? ['hr.view']).join(','),
    },
    body: new Uint8Array(buffer),
  });
  const text = await res.text();
  return { status: res.status, json: text ? JSON.parse(text) : null };
}

beforeAll(async () => {
  await owner.connect();
  tenantA = (await owner.query(`SELECT provision_tenant($1) AS id`, [`it_sumprev_a_${Date.now()}`])).rows[0].id;
  tenantB = (await owner.query(`SELECT provision_tenant($1) AS id`, [`it_sumprev_b_${Date.now()}`])).rows[0].id;
  userA = testUserId(tenantA, 1);
  const entity = (
    await owner.query(`INSERT INTO legal_entities (tenant_id, name) VALUES ($1, 'Sum Ltd') RETURNING id`, [tenantA])
  ).rows[0].id;
  const locId = (
    await owner.query(
      `INSERT INTO work_locations (tenant_id, entity_id, name, state_code) VALUES ($1, $2, 'Pune HQ', 'MH') RETURNING id`,
      [tenantA, entity],
    )
  ).rows[0].id;
  const empId = (
    await owner.query(
      `INSERT INTO employees (tenant_id, employee_code, full_name, date_of_birth, gender, date_of_joining, location_id)
       VALUES ($1, 'SUM-1', 'Summary Person', '1990-01-01', 'MALE', '2020-01-01', $2) RETURNING id`,
      [tenantA, locId],
    )
  ).rows[0].id;
  // Stored December: 20 present, 10 weekly off (30 days marked; summary says 21 worked -> WORKED_DAYS_DIFFER).
  for (let d = 1; d <= 30; d++) {
    const status = d <= 20 ? 'PRESENT' : 'WEEKLY_OFF';
    await owner.query(
      `INSERT INTO attendance_days (tenant_id, employee_id, day_date, status, worked_minutes, ot_minutes, computed_version)
       VALUES ($1, $2, $3, $4, 480, 0, 'test')`,
      [tenantA, empId, `2026-12-${String(d).padStart(2, '0')}`, status],
    );
  }

  app = await NestFactory.create(AppModule, { logger: ['error'] });
  app.use(
    express.raw({
      type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
      limit: '20mb',
    }),
  );
  app.use(express.json({ limit: '1mb' }));
  await app.listen(0);
  baseUrl = `http://127.0.0.1:${app.getHttpServer().address().port}`;
}, 60_000);

afterAll(async () => {
  await app?.close();
  await owner.query('SELECT purge_tenant($1)', [tenantA]).catch(() => undefined);
  await owner.query('SELECT purge_tenant($1)', [tenantB]).catch(() => undefined);
  await owner.end();
}, 60_000);

describe('summary attendance preview and reconciliation', () => {
  it('reconciles summary rows against stored days without ever writing attendance_days or Payable Days as input', async () => {
    const buf = await buildXlsx([
      ['Attendance Summary Dec-2026', null, null, null, null, null, null, null, null],
      ['Employee Code', 'Employee Name', 'Worked Days', 'Weekend', 'Holidays', 'Paid Off', 'Leaves', 'Payable Days', 'Month'],
      ['SUM-1', 'Summary Person', 21, 10, 0, 0, 0, 29, 'Dec-2026'], // 21+10=31 != stated 29 -> MISMATCH, and stated 29 != stored 20 worked
      ['SUM-1', 'Clean Row', 20, 10, 0, 0, 0, 30, 'Dec-2026'], // clean vs stored worked (20)
      ['GHOST-9', 'Unknown Person', 20, 10, 0, 0, 0, 30, 'Dec-2026'],
    ]);
    const before = await owner.query(`SELECT count(*)::int AS c FROM attendance_days WHERE tenant_id = $1`, [tenantA]);
    const empBefore = await owner.query(`SELECT count(*)::int AS c FROM employees WHERE tenant_id = $1`, [tenantA]);

    const res = await preview(buf);
    expect(res.status, JSON.stringify(res.json)).toBe(200);
    expect(res.json.periodMonth).toBe('2026-12');
    expect(res.json.rows).toHaveLength(3);

    const mismatched = res.json.rows[0];
    expect(mismatched.computedPayableDays).toBe(31);
    expect(mismatched.stated.payableDays).toBe(29); // NEVER overwritten by 31
    expect(mismatched.issues.some((i: any) => i.code === 'PAYABLE_DAYS_MISMATCH' && i.severity === 'error')).toBe(true);
    expect(mismatched.usableForReconciliation).toBe(false);

    const clean = res.json.rows[1];
    expect(clean.matchStatus).toBe('MATCHED');
    expect(clean.computedPayableDays).toBe(30);
    expect(clean.stated.payableDays).toBe(30);
    expect(clean.stored.markedDays).toBe(30);
    expect(clean.differences).toEqual([]);
    expect(clean.usableForReconciliation).toBe(true);

    const ghost = res.json.rows[2];
    expect(ghost.matchStatus).toBe('UNKNOWN_CODE');
    expect(ghost.employeeId).toBeNull();

    const after = await owner.query(`SELECT count(*)::int AS c FROM attendance_days WHERE tenant_id = $1`, [tenantA]);
    const empAfter = await owner.query(`SELECT count(*)::int AS c FROM employees WHERE tenant_id = $1`, [tenantA]);
    expect(after.rows[0].c).toBe(before.rows[0].c);
    expect(empAfter.rows[0].c).toBe(empBefore.rows[0].c);

    const audit = await owner.query(
      `SELECT after FROM audit_log WHERE tenant_id = $1 AND action = 'attendance.summary_previewed'`,
      [tenantA],
    );
    expect(audit.rows.length).toBe(1);
    expect(JSON.stringify(audit.rows[0].after)).not.toContain('Summary Person');
    expect(JSON.stringify(audit.rows[0].after)).not.toContain('SUM-1');
  });

  it('refuses when month is not explicit and not given, refuses non-summary sheets, checks role and tenant', async () => {
    const noMonth = await buildXlsx([
      ['Employee Code', 'Worked Days', 'Weekend', 'Holidays', 'Payable Days'],
      ['SUM-1', 20, 10, 0, 30],
    ]);
    expect((await preview(noMonth)).status).toBe(400);
    expect((await preview(noMonth, { query: '?period=2026-12' })).status).toBe(200);

    const longSheet = await buildXlsx([
      ['employeeId', 'date', 'status'],
      ['x', '2026-12-01', 'P'],
    ]);
    expect((await preview(longSheet, { query: '?period=2026-12' })).status).toBe(400);

    const okBuf = await buildXlsx([
      ['Employee Code', 'Worked Days', 'Weekend', 'Holidays', 'Payable Days'],
      ['SUM-1', 20, 10, 0, 30],
    ]);
    expect((await preview(okBuf, { roles: ['payroll.view'] })).status).toBe(403);
    // Tenant B has no SUM-1 -> UNKNOWN_CODE, never sees tenant A's row as MATCHED.
    const other = await preview(okBuf, { query: '?period=2026-12', tenantId: tenantB });
    expect(other.status).toBe(200);
    expect(other.json.rows[0].matchStatus).toBe('UNKNOWN_CODE');
  });
});
