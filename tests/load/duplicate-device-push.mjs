#!/usr/bin/env node
/**
 * Chaos drill: duplicate device push.
 *
 * The same punch delivered twice (gateway replay) must create exactly ONE
 * punch: attendance_punches is deduped on (tenant, employee, device_punch_id).
 *
 * Usage: node tests/load/duplicate-device-push.mjs
 * Env: DATABASE_URL (owner), E2E_API_BASE
 * Writes: tests/load/artifacts/duplicate-device-push.json
 */
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import pg from 'pg';

const HERE = dirname(fileURLToPath(import.meta.url));
const OWNER_URL = process.env.DATABASE_URL ?? 'postgres://postgres:hrms_dev_only@localhost:55432/hrms';
const API = process.env.E2E_API_BASE ?? 'http://localhost:3000';
const USER_1 = '11111111-1111-4111-8111-111111111111';
const ROLES = 'hr.view,hr.write,payroll.view,payroll.run,payroll.approve';

const owner = new pg.Client({ connectionString: OWNER_URL });
await owner.connect();

const tenantName = `dup_push_${Date.now()}`;
const { rows } = await owner.query(`SELECT provision_tenant($1) AS id`, [tenantName]);
const tenantId = rows[0].id;

function headers(userId) {
  return { 'content-type': 'application/json', 'x-tenant-id': tenantId, 'x-user-id': userId, 'x-roles': ROLES };
}

const report = { generatedAt: new Date().toISOString(), tenantId };

try {
  const entity = (await owner.query(`INSERT INTO legal_entities (tenant_id, name) VALUES ($1, 'Dup Ltd') RETURNING id`, [tenantId])).rows[0].id;
  const location = (await owner.query(`INSERT INTO work_locations (tenant_id, entity_id, name, state_code) VALUES ($1, $2, 'Dup MH', 'MH') RETURNING id`, [tenantId, entity])).rows[0].id;
  const emp = (await owner.query(`INSERT INTO employees (tenant_id, employee_code, full_name, date_of_birth, gender, date_of_joining, location_id, status) VALUES ($1,'DUP-1','Dup Employee','1990-01-01','MALE','2026-11-01',$2,'ACTIVE') RETURNING id`, [tenantId, location])).rows[0].id;

  // register a device (as operator with hr.write) to get a credential
  const devRes = await fetch(`${API}/v1/devices`, {
    method: 'POST',
    headers: headers(USER_1),
    body: JSON.stringify({ name: 'Dup Device', locationId: location, serialNumber: `DUP-${Date.now()}` }),
  });
  if (!devRes.ok) throw new Error(`device register failed: ${devRes.status} ${await devRes.text()}`);
  const dev = await devRes.json();
  const deviceId = dev.device.id ?? dev.device?.id ?? dev.id;
  const credential = dev.credential;

  const punch = {
    employeeCode: 'DUP-1',
    timestamp: '2026-11-05T09:00:00',
    punchType: 'IN',
    devicePunchId: 'PUNCH-REPLAY-001',
  };

  // first push
  const r1 = await fetch(`${API}/v1/devices/punches`, {
    method: 'POST',
    headers: { ...headers(USER_1), 'x-device-credential': credential },
    body: JSON.stringify({ deviceId, credential, punches: [punch] }),
  });
  const j1 = await r1.json();
  // second push: same punch, same devicePunchId
  const r2 = await fetch(`${API}/v1/devices/punches`, {
    method: 'POST',
    headers: { ...headers(USER_1), 'x-device-credential': credential },
    body: JSON.stringify({ deviceId, credential, punches: [punch] }),
  });
  const j2 = await r2.json();

  const count = await owner.query(`SELECT count(*)::int AS n FROM attendance_punches WHERE tenant_id = $1 AND employee_id = $2`, [tenantId, emp]);
  const punches = count.rows[0].n;

  report.first = j1;
  report.second = j2;
  report.punchesInDb = punches;

  report.checks = {
    firstInsertedOne: (j1.inserted ?? 0) === 1,
    secondDeduped: (j2.deduped ?? 0) === 1 || (j2.inserted ?? 0) === 0,
    exactlyOnePunchInDb: punches === 1,
  };

  const artifacts = join(HERE, 'artifacts');
  mkdirSync(artifacts, { recursive: true });
  writeFileSync(join(artifacts, 'duplicate-device-push.json'), JSON.stringify(report, null, 2));

  console.log('\nduplicate device push');
  for (const [name, ok] of Object.entries(report.checks)) console.log(`  ${ok ? 'ok  ' : 'FAIL'} ${name}`);
  console.log(`  punches in db: ${punches} (expected 1)`);
  if (Object.values(report.checks).some((ok) => !ok)) process.exitCode = 1;
} catch (error) {
  console.error(error instanceof Error ? error.message : error);
  process.exitCode = 1;
} finally {
  await owner.end();
}