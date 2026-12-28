/**
 * Permanent synthetic regression tests for defects found during multi-agent
 * rigorous user testing on the cutover build:
 *  - duplicate UAN / PAN guards on manual POST/PATCH, import resolve CREATE_NEW
 *    (both cross-existing and in-batch PAN), and import commit race window;
 *  - bank account approve status guard (no third-user re-approval of ACTIVE);
 *  - bank accountHolder spreadsheet formula validation on standalone create;
 *  - reimbursement & FBP validation returning 400 (not 500 from dynamic require);
 *    and FBP effectiveTo < effectiveFrom refusal;
 *  - compliance filings amount/date validation returning 400 (not 500 on BigInt);
 *  - manual attendance upsert refusing locked days with 400 (data unchanged);
 *  - onboarding override periodId UUID validation at request time;
 *  - parser row warnings (DATE_AMBIGUOUS, EMAIL_INVALID) surfaced in preview,
 *    detail and rows.xlsx 'Issues' column without changing row outcomes/counts;
 *  - employees list panMissing=true|false query filter + strict validation;
 *  - per-tenant scope of uniqueness (two different tenants may share a UAN).
 *
 * Synthetic data only. Every tenant created is purged in afterAll.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { NestFactory } from '@nestjs/core';
import type { INestApplication } from '@nestjs/common';
import express from 'express';
import pg from 'pg';
import writeXlsxFile from 'write-excel-file/node';
import { readWorkbook } from '@hrms/importers';
import { AppModule } from '../src/app.module.js';
import { testUserId } from './test-ids.js';

const XLSX = 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet';
const OWNER_URL = process.env.DATABASE_URL ?? 'postgres://postgres:hrms_dev_only@localhost:55432/hrms';
const owner = new pg.Client({ connectionString: OWNER_URL });

let app: INestApplication;
let baseUrl = '';
let tenantA = '';
let tenantB = '';
const tenants: string[] = [];

const HR_FULL = ['hr.view', 'hr.write', 'payroll.view', 'payroll.run', 'payroll.approve', 'payroll.export'];
const TEST_IFSC = 'HDFC0001234';

async function call(
  method: string,
  path: string,
  opts: { body?: unknown; raw?: Buffer; tenantId?: string; userId?: string; roles?: string[] } = {},
) {
  const res = await fetch(baseUrl + path, {
    method,
    headers: {
      'content-type': opts.raw ? XLSX : 'application/json',
      'x-tenant-id': opts.tenantId ?? tenantA,
      'x-user-id': opts.userId ?? testUserId(opts.tenantId ?? tenantA, 1),
      'x-roles': (opts.roles ?? HR_FULL).join(','),
    },
    body: opts.raw ?? (opts.body === undefined ? undefined : JSON.stringify(opts.body)),
  });
  const buf = Buffer.from(await res.arrayBuffer());
  const ct = res.headers.get('content-type') ?? '';
  const json = ct.includes('json') && buf.length ? JSON.parse(buf.toString('utf8')) : null;
  return { status: res.status, json, buf };
}

let seq = 100;
function synthUan(): string {
  seq += 1;
  return '74' + String(1000000000 + seq).slice(-10);
}
function synthPan(): string {
  seq += 1;
  return 'QWERT' + String(1000 + seq).slice(-4) + 'Z';
}

async function mkEmpWithLoc(code: string, locId: string, extra: Record<string, unknown> = {}, tenantId = tenantA) {
  const r = await call('POST', '/v1/employees', {
    tenantId,
    body: {
      employeeCode: code,
      fullName: 'QA Regression Person ' + code,
      status: 'ACTIVE',
      dateOfBirth: '1990-05-04',
      gender: 'FEMALE',
      dateOfJoining: '2024-04-01',
      locationId: locId,
      ...extra,
    },
  });
  expect(r.status, JSON.stringify(r.json)).toBe(201);
  return r.json.id as string;
}

const IMP_HEADERS = ['Emp Code', 'Employee Name', "Father's Name", 'DOB', 'Gender', 'DOJ', 'Mobile', 'Email', 'PAN', 'UAN', 'Aadhaar No'];
async function importBook(locId: string, rows: Array<Record<string, unknown>>, tenantId = tenantA) {
  const h = [...IMP_HEADERS];
  for (const r of rows) for (const k of Object.keys(r)) if (!h.includes(k)) h.push(k);
  const data = [h, ...rows.map((r) => h.map((k) => (r[k] !== undefined ? r[k] : '')))];
  const wb = await writeXlsxFile([{ sheet: 'Employee Master', data }]).toBuffer();
  const res = await call('POST', `/v1/employee-imports?mappings=${encodeURIComponent(JSON.stringify({ locationId: locId }))}`, {
    tenantId,
    raw: wb,
  });
  expect(res.status, JSON.stringify(res.json)).toBe(201);
  const importId = res.json.importId as string;
  const detail = await call('GET', `/v1/employee-imports/${importId}`, { tenantId });
  return { importId, preview: res.json, detail: detail.json, rows: detail.json.rows as any[] };
}

let locA = '';

beforeAll(async () => {
  await owner.connect();
  tenantA = (await owner.query('SELECT provision_tenant($1) AS id', ['it_qareg_a_' + Date.now()])).rows[0].id;
  tenantB = (await owner.query('SELECT provision_tenant($1) AS id', ['it_qareg_b_' + Date.now()])).rows[0].id;
  tenants.push(tenantA, tenantB);
  app = await NestFactory.create(AppModule, { logger: ['error'] });
  app.use(express.json({ limit: '5mb' }));
  app.use(express.raw({ type: XLSX, limit: '20mb' }));
  await app.listen(0);
  baseUrl = 'http://127.0.0.1:' + app.getHttpServer().address().port;

  const le = await call('POST', '/v1/legal-entities', { body: { name: 'QA Regression Entity' } });
  expect(le.status).toBe(201);
  const loc = await call('POST', '/v1/work-locations', { body: { entityId: le.json.id, name: 'QA Location MH', stateCode: 'MH' } });
  expect(loc.status).toBe(201);
  locA = loc.json.id;
}, 90_000);

afterAll(async () => {
  await app?.close();
  for (const id of tenants) await owner.query('SELECT purge_tenant($1)', [id]).catch(() => undefined);
  await owner.end();
}, 60_000);

describe('duplicate UAN/PAN protection across write paths', () => {
  it('blocks manual duplicate UAN/PAN POST and PATCH, allows own-value PATCH, stays per-tenant', async () => {
    const uan = synthUan();
    const pan = synthPan();
    const id1 = await mkEmpWithLoc('DUP-SEED-1', locA, { uan, pan });
    expect(await mkEmpWithLoc('DUP-SEED-2', locA)).toBeTruthy();

    // Another tenant may use the same UAN (per-tenant scope, no cross-tenant leak)
    const idB = await mkEmpWithLoc('DUP-SEED-B', (await call('POST', '/v1/work-locations', { tenantId: tenantB, body: { entityId: (await call('POST', '/v1/legal-entities', { tenantId: tenantB, body: { name: 'Tenant B Entity' } })).json.id, name: 'B Loc', stateCode: 'KA' } })).json.id, { uan }, tenantB);
    expect(idB).toBeTruthy();

    const manualUan = await call('POST', '/v1/employees', {
      body: { employeeCode: 'DUP-MAN-U', fullName: 'QA Dup U', status: 'DRAFT', locationId: locA, uan },
    });
    expect(manualUan.status).toBe(400);
    expect(String(manualUan.json.error ?? manualUan.json.message)).toContain('UAN');

    const manualPan = await call('POST', '/v1/employees', {
      body: { employeeCode: 'DUP-MAN-P', fullName: 'QA Dup P', status: 'DRAFT', locationId: locA, pan },
    });
    expect(manualPan.status).toBe(400);
    expect(String(manualPan.json.error ?? manualPan.json.message)).toContain('PAN');

    const id2 = (await owner.query('SELECT id FROM employees WHERE tenant_id=$1 AND employee_code=$2', [tenantA, 'DUP-SEED-2'])).rows[0].id;
    const patchOtherUan = await call('PATCH', `/v1/employees/${id2}`, { body: { uan } });
    expect(patchOtherUan.status).toBe(400);

    const patchSelfUan = await call('PATCH', `/v1/employees/${id1}`, { body: { uan, fatherName: 'Self Patch Fine' } });
    expect(patchSelfUan.status, JSON.stringify(patchSelfUan.json)).toBe(200);
  });

  it('blocks resolve CREATE_NEW against existing UAN/PAN and in-batch duplicate PAN', async () => {
    const uan = synthUan();
    const pan = synthPan();
    await mkEmpWithLoc('EXIST-U1', locA, { uan, pan });

    // Cross-existing UAN row held for decision -> CREATE_NEW refused 400
    const b1 = await importBook(locA, [{ 'Emp Code': 'NEW-C1', 'Employee Name': 'Other Name U', Gender: 'MALE', DOB: '1990-08-08', DOJ: '2026-03-05', Mobile: '9000000131', Email: 'qa-new-c1@example.invalid', UAN: uan }]);
    const r1 = b1.rows.find((r) => r.outcome === 'NEEDS_DECISION');
    expect(r1, JSON.stringify(b1.preview.counts) + ' ' + JSON.stringify(b1.rows)).toBeTruthy();
    const res1 = await call('POST', `/v1/employee-imports/${b1.importId}/resolve`, {
      body: { decisions: [{ sheet: r1.sheet, row: r1.row, action: 'CREATE_NEW' }] },
    });
    expect(res1.status, JSON.stringify(res1.json)).toBe(400);
    expect(String(res1.json.code ?? res1.json.message)).toContain('UAN');

    // Cross-existing PAN row held for decision -> CREATE_NEW refused 400
    const b2 = await importBook(locA, [{ 'Emp Code': 'NEW-P1', 'Employee Name': 'Other Name P', Gender: 'MALE', DOB: '1991-04-09', DOJ: '2026-03-05', Mobile: '9000000231', Email: 'qa-new-p1@example.invalid', PAN: pan }]);
    const r2 = b2.rows.find((r) => r.outcome === 'NEEDS_DECISION');
    expect(r2).toBeTruthy();
    const res2 = await call('POST', `/v1/employee-imports/${b2.importId}/resolve`, {
      body: { decisions: [{ sheet: r2.sheet, row: r2.row, action: 'CREATE_NEW' }] },
    });
    expect(res2.status, JSON.stringify(res2.json)).toBe(400);
    expect(String(res2.json.code ?? res2.json.message)).toContain('PAN');

    // In-batch duplicate PAN on two different codes -> both CREATE_NEW refused 400
    const sharedPan = synthPan();
    const b3 = await importBook(locA, [
      { 'Emp Code': 'IPAN-1', 'Employee Name': 'IPan One', Gender: 'MALE', DOB: '1991-02-03', DOJ: '2026-03-05', Mobile: '9000000331', Email: 'qa-ipan1@example.invalid', PAN: sharedPan },
      { 'Emp Code': 'IPAN-2', 'Employee Name': 'IPan Two', Gender: 'FEMALE', DOB: '1992-04-05', DOJ: '2026-03-05', Mobile: '9000000431', Email: 'qa-ipan2@example.invalid', PAN: sharedPan },
    ]);
    // Preview keeps first PAN row CREATE and holds subsequent same-PAN row NEEDS_DECISION.
    expect(b3.preview.counts.create).toBe(1);
    expect(b3.preview.counts.needsDecision).toBe(1);
    const dec3 = b3.rows.filter((r) => r.outcome === 'NEEDS_DECISION').map((r) => ({ sheet: r.sheet, row: r.row, action: 'CREATE_NEW' }));
    expect(dec3.length).toBe(1);
    const res3 = await call('POST', `/v1/employee-imports/${b3.importId}/resolve`, { body: { decisions: dec3 } });
    expect(res3.status, JSON.stringify(res3.json)).toBe(400);
  });

  it('commit guard prevents duplicate UAN even if another employee takes the UAN after preview', async () => {
    const uanLater = synthUan();
    const b = await importBook(locA, [{ 'Emp Code': 'RACE-U1', 'Employee Name': 'Race Person U', UAN: uanLater, DOJ: '2024-04-01' }]);
    expect(b.preview.counts.create).toBe(1);

    // Someone creates employee with that UAN manually after preview (not yet used at preview time)
    await mkEmpWithLoc('RACE-MANUAL', locA, { uan: uanLater });

    const beforeCount = Number((await owner.query('SELECT count(*)::int AS c FROM employees WHERE tenant_id=$1', [tenantA])).rows[0].c);
    const cm = await call('POST', `/v1/employee-imports/${b.importId}/commit`);
    // Either whole-batch 400 refusal or per-row failed with 0 created - never a second person with that UAN
    if (cm.status === 201) {
      expect(cm.json.created).toBe(0);
    } else {
      expect(cm.status).toBe(400);
    }
    const afterCount = Number((await owner.query('SELECT count(*)::int AS c FROM employees WHERE tenant_id=$1', [tenantA])).rows[0].c);
    expect(afterCount).toBe(beforeCount);
    const uans = await owner.query('SELECT uan FROM employees WHERE tenant_id=$1 AND uan IS NOT NULL', [tenantA]);
    // Verified via API count of employees created for RACE-U1 code: zero created
    const raceEmp = await owner.query("SELECT count(*)::int AS c FROM employees WHERE tenant_id=$1 AND employee_code='RACE-U1'", [tenantA]);
    expect(raceEmp.rows[0].c).toBe(0);
    expect(uans.rows.length).toBeGreaterThan(0);
  });
});

describe('bank approval status guard and holder validation', () => {
  it('allows only first distinct-checker approval of PENDING_APPROVAL and never re-approves ACTIVE', async () => {
    const empId = await mkEmpWithLoc('BANK-GUARD-1', locA);
    const creator = testUserId(tenantA, 1);
    const checker = testUserId(tenantA, 2);
    const third = testUserId(tenantA, 3);

    const ba = await call('POST', `/v1/employees/${empId}/bank-accounts`, {
      userId: creator,
      body: { accountHolder: 'QA Bank Holder', accountNumber: '123456789012', ifsc: TEST_IFSC },
    });
    expect(ba.status, JSON.stringify(ba.json)).toBe(201);
    const bankId = ba.json.id as string;

    const selfApprove = await call('POST', `/v1/employees/${empId}/bank-accounts/${bankId}/approve`, { userId: creator });
    expect(selfApprove.status).toBeGreaterThanOrEqual(400);

    const firstApprove = await call('POST', `/v1/employees/${empId}/bank-accounts/${bankId}/approve`, { userId: checker });
    expect(firstApprove.status, JSON.stringify(firstApprove.json)).toBe(201);

    const reApprove = await call('POST', `/v1/employees/${empId}/bank-accounts/${bankId}/approve`, { userId: third });
    expect(reApprove.status, JSON.stringify(reApprove.json)).toBe(400);

    const auditCount = await owner.query("SELECT count(*)::int AS c FROM audit_log WHERE tenant_id=$1 AND action='bank_account.approved' AND entity_id=$2", [tenantA, bankId]);
    expect(auditCount.rows[0].c).toBe(1);
  });

  it('rejects formula accountHolder on standalone bank endpoint with 400', async () => {
    const empId = await mkEmpWithLoc('BANK-HOLDER-1', locA);
    const bad = await call('POST', `/v1/employees/${empId}/bank-accounts`, {
      body: { accountHolder: '=1+1', accountNumber: '123456789013', ifsc: TEST_IFSC },
    });
    expect(bad.status).toBe(400);
    const ok = await call('POST', `/v1/employees/${empId}/bank-accounts`, {
      body: { accountHolder: 'QA Normal Holder', accountNumber: '123456789014', ifsc: TEST_IFSC },
    });
    expect(ok.status, JSON.stringify(ok.json)).toBe(201);
  });
});

describe('input validation never turns into HTTP 500', () => {
  it('reimbursement rejects bad amounts, empty purpose and non-UUID employee id with 400', async () => {
    const empId = await mkEmpWithLoc('REIMB-1', locA);
    expect((await call('POST', `/v1/employees/${empId}/reimbursements`, { body: { purpose: 'QA Travel', amountPaise: 'abc', incurredOn: '2026-10-05' } })).status).toBe(400);
    expect((await call('POST', `/v1/employees/${empId}/reimbursements`, { body: { purpose: '  ', amountPaise: '100', incurredOn: '2026-10-05' } })).status).toBe(400);
    expect((await call('POST', '/v1/employees/not-a-uuid/reimbursements', { body: { purpose: 'QA Travel', amountPaise: '100', incurredOn: '2026-10-05' } })).status).toBe(400);
    expect((await call('POST', `/v1/employees/${empId}/reimbursements`, { body: { purpose: 'QA Travel', amountPaise: '150000', incurredOn: '2026-10-05' } })).status).toBe(201);
  });

  it('FBP rejects bad amount and inverted effective date range with 400', async () => {
    const empId = await mkEmpWithLoc('FBP-1', locA);
    expect((await call('POST', `/v1/employees/${empId}/fbp`, { body: { dailyPaise: 'abc', effectiveFrom: '2026-04-01' } })).status).toBe(400);
    expect((await call('POST', `/v1/employees/${empId}/fbp`, { body: { dailyPaise: '200000', effectiveFrom: '2026-12-01', effectiveTo: '2026-04-01' } })).status).toBe(400);
    expect((await call('POST', `/v1/employees/${empId}/fbp`, { body: { dailyPaise: '200000', effectiveFrom: '2026-04-01', effectiveTo: '2027-03-31' } })).status).toBe(201);
  });

  it('compliance filings reject bad/missing amount and invalid date with 400 (never 500)', async () => {
    // Amount/date pre-validation runs before item lookup -> random valid UUID itemId is fine and deterministic
    const itemId = '11111111-2222-4333-8444-555555555555';
    const base = { filingDate: '2026-10-15', reference: 'QA-REG-FILING-' + Date.now() };
    expect((await call('POST', `/v1/compliance/items/${itemId}/filings`, { body: { ...base, amountFiledPaise: 'abc' } })).status).toBe(400);
    expect((await call('POST', `/v1/compliance/items/${itemId}/filings`, { body: { ...base, reference: base.reference + '-m' } })).status).toBe(400);
    expect((await call('POST', `/v1/compliance/items/${itemId}/filings`, { body: { ...base, amountFiledPaise: '-5' } })).status).toBe(400);
    expect((await call('POST', `/v1/compliance/items/${itemId}/filings`, { body: { ...base, filingDate: '2026-02-30', amountFiledPaise: '100' } })).status).toBe(400);
    // Valid body with nonexistent itemId must pass validation and hit clean 404 (never 500)
    expect((await call('POST', `/v1/compliance/items/${itemId}/filings`, { body: { ...base, amountFiledPaise: '10000' } })).status).toBe(404);
  });

  it('manual attendance upsert on a locked day returns 400 and leaves stored day unchanged', async () => {
    const tLock = (await owner.query('SELECT provision_tenant($1) AS id', ['it_qareg_lock_' + Date.now()])).rows[0].id;
    tenants.push(tLock);
    const leL = await call('POST', '/v1/legal-entities', { tenantId: tLock, body: { name: 'Lock Entity' } });
    const locL = (await call('POST', '/v1/work-locations', { tenantId: tLock, body: { entityId: leL.json.id, name: 'Lock Loc', stateCode: 'MH' } })).json.id;
    const empId = await mkEmpWithLoc('ATT-LOCK-1', locL, {}, tLock);
    const days: any[] = [];
    for (let d = 1; d <= 30; d++) days.push({ employeeId: empId, date: `2026-11-${String(d).padStart(2, '0')}`, status: 'PRESENT', workedMinutes: 480, otMinutes: 0 });
    expect((await call('POST', '/v1/attendance/days', { tenantId: tLock, body: { days } })).status).toBe(201);
    const lock = await call('POST', '/v1/attendance/lock', { tenantId: tLock, body: { periodStart: '2026-11-01', periodEnd: '2026-11-30' } });
    expect(lock.status, JSON.stringify(lock.json)).toBe(201);

    const edit = await call('POST', '/v1/attendance/days', { tenantId: tLock, body: { days: [{ employeeId: empId, date: '2026-11-05', status: 'ABSENT', workedMinutes: 0, otMinutes: 0 }] } });
    expect(edit.status).toBe(400);
    expect(String(edit.json.message)).toContain('locked');

    const stored = await owner.query('SELECT status FROM attendance_days WHERE tenant_id=$1 AND employee_id=$2 AND day_date=$3::date', [tLock, empId, '2026-11-05']);
    expect(stored.rows[0].status).toBe('PRESENT');
  });

  it('onboarding override create validates periodId UUID at request time', async () => {
    const empId = await mkEmpWithLoc('OVR-PID-1', locA);
    const bad = await call('POST', `/v1/employees/${empId}/onboarding/overrides`, {
      body: { reason: 'Synthetic period validation reason text', periodId: 'not-a-uuid' },
    });
    expect(bad.status).toBe(400);
    expect(String(bad.json.message)).toContain('periodId');
  });
});

describe('parser warnings surfaced and panMissing list filter', () => {
  it('returns DATE_AMBIGUOUS and EMAIL_INVALID in preview, detail and rows.xlsx Issues column without changing CREATE outcome', async () => {
    const b = await importBook(locA, [
      { 'Emp Code': 'AMBIG-W1', 'Employee Name': 'QA Ambig Person', DOJ: '03/04/2026', DOB: '1991-05-06', Gender: 'FEMALE' },
      { 'Emp Code': 'EMAIL-W1', 'Employee Name': 'QA Email Person', DOJ: '2026-04-03', DOB: '1992-06-07', Gender: 'MALE', Email: 'not-an-email' },
    ]);
    const codes = (b.preview.issues || []).map((i: any) => i.code);
    expect(codes).toContain('DATE_AMBIGUOUS');
    expect(codes).toContain('EMAIL_INVALID');

    const detailCodes = (b.detail.issues || []).map((i: any) => i.code);
    expect(detailCodes).toContain('DATE_AMBIGUOUS');

    const r = b.rows.find((x) => x.employeeCode === 'AMBIG-W1');
    expect(r, JSON.stringify(b.rows)).toBeTruthy();
    expect(r.outcome).toBe('CREATE');

    const rx = await call('GET', `/v1/employee-imports/${b.importId}/rows.xlsx`, { roles: ['hr.view'] });
    expect(rx.status).toBe(200);
    const sheets = await readWorkbook(rx.buf);
    const rowCells = sheets[0]!.rows.map((r) => r.map((c) => c.text));
    const headerCells = rowCells[0]!;
    expect(headerCells).toContain('Issues');
    const colIdx = headerCells.indexOf('Issues');
    const codeCol = headerCells.indexOf('Employee code');
    const target = rowCells.find((r) => r[codeCol] === 'AMBIG-W1');
    expect(target, JSON.stringify(rowCells)).toBeTruthy();
    expect(target![colIdx]).toContain('DATE_AMBIGUOUS');
  });

  it('supports panMissing=true|false list filter with strict boolean validation', async () => {
    const yesId = await mkEmpWithLoc('PM-YES-1', locA, { statutoryFlags: { panMissing: true, pf: false } });
    const noId = await mkEmpWithLoc('PM-NO-1', locA, { statutoryFlags: { panMissing: false, pf: false } });

    const t = await call('GET', '/v1/employees?panMissing=true&pageSize=200');
    expect(t.status).toBe(200);
    const tIds = (t.json.items || []).map((x: any) => x.id);
    expect(tIds).toContain(yesId);
    expect(tIds).not.toContain(noId);

    const f = await call('GET', '/v1/employees?panMissing=false&pageSize=200');
    expect(f.status).toBe(200);
    const fIds = (f.json.items || []).map((x: any) => x.id);
    expect(fIds).toContain(noId);
    expect(fIds).not.toContain(yesId);

    expect((await call('GET', '/v1/employees?panMissing=bogus')).status).toBe(400);
  });
});

describe('adversarial input hardening: identifier formats, bidi controls, reimbursement purpose', () => {
  it('rejects malformed UAN on manual POST and PATCH, trims outer spaces on valid 12-digit UAN', async () => {
    const badUans = ['7512-3456-7890', '７５１２３４５６７８９０', '75123456789A', '12345678901', '1234567890123', 751234567890, '75 1234 5678'];
    let n = 0;
    for (const uan of badUans) {
      n++;
      const r = await call('POST', '/v1/employees', { body: { employeeCode: 'UAN-FMT-BAD-' + n, fullName: 'QA Bad Uan', status: 'DRAFT', locationId: locA, uan } });
      expect(r.status, JSON.stringify({ uan, status: r.status })).toBe(400);
    }
    const good = synthUan();
    const created = await mkEmpWithLoc('UAN-FMT-OK', locA, { uan: '  ' + good + '  ' });
    expect(created).toBeTruthy();

    // PATCH attempts with malformed UAN all refused, original UAN unchanged
    const patchBad = await call('PATCH', `/v1/employees/${created}`, { body: { uan: '75-123456789' } });
    expect(patchBad.status).toBe(400);
    const got = await call('GET', `/v1/employees/${created}`);
    expect(got.json.uan).toBe(good);
  });

  it('rejects malformed PAN (fullwidth, length, non-string) on POST and PATCH, uppercases valid lowercase PAN', async () => {
    const badPans = ['ＱＷＥＲＴ１２３４Ｚ', '12345', 'ABCDE12345F', 'ABCDE1234', 'ABCD1234EF', 12345];
    let n = 0;
    for (const pan of badPans) {
      n++;
      const r = await call('POST', '/v1/employees', { body: { employeeCode: 'PAN-FMT-BAD-' + n, fullName: 'QA Bad Pan', status: 'DRAFT', locationId: locA, pan } });
      expect(r.status).toBe(400);
    }
    const lowerPan = synthPan().toLowerCase();
    const id = await mkEmpWithLoc('PAN-FMT-LOWER', locA, { pan: lowerPan });
    const got = await call('GET', `/v1/employees/${id}`);
    expect(got.json.pan).toBe(lowerPan.toUpperCase());

    const patchBad = await call('PATCH', `/v1/employees/${id}`, { body: { pan: 'not-a-pan' } });
    expect(patchBad.status).toBe(400);
  });

  it('rejects bidi override/embedding/isolate controls in names while allowing normal Indian scripts', async () => {
    const bidiFull = await call('POST', '/v1/employees', { body: { employeeCode: 'BIDI-FULL', fullName: 'QA \u202E spoof\u202C', status: 'DRAFT', locationId: locA } });
    const bidiCode = await call('POST', '/v1/employees', { body: { employeeCode: 'BIDI\u202ACODE', fullName: 'QA Bidi Code', status: 'DRAFT', locationId: locA } });
    const bidiFather = await call('POST', '/v1/employees', { body: { employeeCode: 'BIDI-FATHER', fullName: 'QA Bidi Father', fatherName: 'F\u2067athers', status: 'DRAFT', locationId: locA } });
    expect([bidiFull.status, bidiCode.status, bidiFather.status]).toEqual([400, 400, 400]);

    const okScripts = await mkEmpWithLoc('BIDI-NORMAL-SCRIPTS', locA, { fullName: 'अरुण குமார் শর্মা' });
    expect(okScripts).toBeTruthy();
  });

  it('reimbursement purpose must be a string and bad paise ranges still return 400', async () => {
    const empId = await mkEmpWithLoc('PURPOSE-TYPE-1', locA);
    for (const purpose of [{ text: 'x' }, ['x'], 123, true]) {
      expect((await call('POST', `/v1/employees/${empId}/reimbursements`, { body: { purpose, amountPaise: '100', incurredOn: '2026-10-05' } })).status).toBe(400);
    }
    expect((await call('POST', `/v1/employees/${empId}/reimbursements`, { body: { purpose: 'QA Taxi', amountPaise: '100', incurredOn: '2026-10-05' } })).status).toBe(201);
    expect((await call('POST', `/v1/employees/${empId}/reimbursements`, { body: { purpose: 'QA Neg', amountPaise: '-100', incurredOn: '2026-10-05' } })).status).toBe(400);
    expect((await call('POST', `/v1/employees/${empId}/reimbursements`, { body: { purpose: 'QA Huge', amountPaise: '99999999999999999999999999', incurredOn: '2026-10-05' } })).status).toBe(400);
  });
});
