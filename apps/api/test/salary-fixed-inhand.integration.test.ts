/**
 * `Fixed Inhand` on the salary import (O5): check only, never a component.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { NestFactory } from '@nestjs/core';
import type { INestApplication } from '@nestjs/common';
import express from 'express';
import pg from 'pg';
import writeXlsxFile from 'write-excel-file/node';
import { AppModule } from '../src/app.module.js';
import { testUserId } from './test-ids.js';
import { checkFixedInhand } from '../src/salary-imports/fixed-inhand.js';

const OWNER_URL =
  process.env.DATABASE_URL ?? 'postgres://postgres:hrms_dev_only@localhost:55432/hrms';
const owner = new pg.Client({ connectionString: OWNER_URL });

let app: INestApplication;
let baseUrl: string;
let tenantId: string;
let userId: string;
let expectedNetPaise: string;

async function makeXlsx(fi1: number, fi2: number): Promise<Buffer> {
  // Mirror the real register: `Update Emp code` header, `Fixed Inhand` left of the Fixed_Gross columns.
  const rows = [
    ['Sno', 'Update Emp code', 'Fixed Inhand', 'Basic + DA', 'HRA'],
    [1, 'FI-1', fi1, 15000, 6000],
    [2, 'FI-2', fi2, 15000, 6000],
  ];
  return writeXlsxFile(
    rows.map((r) => r.map((v) => (typeof v === 'number' ? { type: Number, value: v } : { type: String, value: String(v) }))),
  ).toBuffer();
}

async function preview(buf: Buffer) {
  const res = await fetch(`${baseUrl}/v1/salary-imports?validFrom=2026-12-01`, {
    method: 'POST',
    headers: {
      'content-type': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
      'x-tenant-id': tenantId,
      'x-user-id': userId,
      'x-roles': 'hr.write,hr.view',
    },
    body: new Uint8Array(buf),
  });
  return { status: res.status, json: JSON.parse(await res.text()) };
}

beforeAll(async () => {
  await owner.connect();
  tenantId = (await owner.query(`SELECT provision_tenant($1) AS id`, [`it_fi_${Date.now()}`])).rows[0].id;
  userId = testUserId(tenantId, 1);
  const entity = (await owner.query(`INSERT INTO legal_entities (tenant_id, name) VALUES ($1,'FI Ltd') RETURNING id`, [tenantId])).rows[0].id;
  const loc = (await owner.query(`INSERT INTO work_locations (tenant_id, entity_id, name, state_code) VALUES ($1,$2,'Pune','MH') RETURNING id`, [tenantId, entity])).rows[0].id;
  for (const code of ['FI-1', 'FI-2']) {
    await owner.query(
      `INSERT INTO employees (tenant_id, employee_code, full_name, date_of_birth, gender, date_of_joining, location_id, statutory_flags)
       VALUES ($1, $2, $3, '1990-01-01', 'MALE', '2020-01-01', $4, '{"pf": false, "esi": false, "ptExempt": true}'::jsonb)`,
      [tenantId, code, `Person ${code}`, loc],
    );
  }
  expectedNetPaise = checkFixedInhand({
    statedPaise: '0',
    monthly: { BASIC: '1500000', HRA: '600000' },
    components: [
      { code: 'BASIC', name: 'Basic + DA', kind: 'EARNING', source: 'FIXED', rounding: 'PAISE_HALF_UP', prorate: true, balancing: false, character: 'BASIC', exemptUnder: 'NONE' },
      { code: 'HRA', name: 'HRA', kind: 'EARNING', source: 'FIXED', rounding: 'PAISE_HALF_UP', prorate: true, balancing: false, character: 'HOUSE_ACCOMMODATION', exemptUnder: 'HRA' },
    ],
    policy: {},
    statutory: { flags: { pf: false, esi: false, ptExempt: true }, gender: 'MALE', dateOfBirth: '1990-01-01', stateCode: 'MH' },
    validFrom: '2026-12-01',
  }).computedNetPaise!;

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
  await owner.query('SELECT purge_tenant($1)', [tenantId]).catch(() => undefined);
  await owner.end();
}, 60_000);

describe('Fixed Inhand in the salary import', () => {
  it('matches Update Emp code, reports the check, never adds a component and never blocks creation', async () => {
    const statedMatchRupees = Math.round(Number(expectedNetPaise) / 100);
    const buf = await makeXlsx(statedMatchRupees, statedMatchRupees + 2500);
    const res = await preview(buf);
    expect(res.status, JSON.stringify(res.json)).toBe(201);
    expect(res.json.fixedInhand.present).toBe(true);
    expect(res.json.counts.create).toBe(2); // even the differing row is CREATE, never refused!

    const r1 = res.json.rows.find((r: any) => r.employeeCode === 'FI-1');
    const r2 = res.json.rows.find((r: any) => r.employeeCode === 'FI-2');
    expect(r1).toBeDefined();
    expect(r1.monthly).toEqual({ BASIC: '1500000', HRA: '600000' });
    expect(Object.keys(r1.monthly)).not.toContain('FIXED_INHAND');
    expect(r1.fixedInhand.status).toBe('MATCH');
    expect(r2.fixedInhand.status).toBe('DIFFERS');
    expect(Number(r2.fixedInhand.differencePaise)).toBeGreaterThan(0);
    expect(res.json.issues.some((i: any) => i.code === 'FIXED_INHAND_DIFFERS')).toBe(true);

    // Commit and verify the stored salary version carries ONLY the two components.
    const commit = await fetch(`${baseUrl}/v1/salary-imports/${res.json.importId}/commit`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-tenant-id': tenantId,
        'x-user-id': userId,
        'x-roles': 'hr.write,hr.view',
      },
      body: '{}',
    });
    expect(commit.status, await commit.clone().text()).toBe(201);
    const versions = await owner.query(
      `SELECT components FROM employee_salary_versions WHERE tenant_id = $1`,
      [tenantId],
    );
    expect(versions.rows.length).toBe(2);
    for (const row of versions.rows) {
      expect(Object.keys(row.components.monthly).sort()).toEqual(['BASIC', 'HRA']);
      expect(row.components.components.every((c: any) => c.code !== 'FIXED_INHAND')).toBe(true);
      expect(JSON.stringify(row.components)).not.toContain('fixedInhand');
    }

    // Fresh preview of the same file -> all UNCHANGED (Fixed Inhand does not break idempotency).
    const again = await preview(buf);
    expect(again.json.counts.unchanged).toBe(2);
  });
});
