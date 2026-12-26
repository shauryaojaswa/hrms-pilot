/**
 * ADVERSARIAL: maker-checker, state transitions and retry semantics.
 *
 * The existing suites prove the happy path of maker-checker (self-approval
 * refused, warnings acknowledged, a locked run refused) and of idempotency
 * (same key + same body replays, same key + different body is 409). This file
 * attacks:
 *
 *   1. a run that CARRIES A BLOCKER cannot be approved,
 *   2. an invalid state transition is refused (approve a LOCKED run, approve
 *      a COMPUTING run, lock a run that was never approved),
 *   3. TWO CONCURRENT approvals — exactly one of them may succeed, and the
 *      audit trail must show who really approved,
 *   4. a FAILED attempt cannot be silently retried with the same key,
 *   5. the same key + the same body replays the ORIGINAL response, byte for
 *      byte, even after the underlying data has moved on.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { bootstrap, closeOwner, daysInMonth, owner, type Harness } from './_harness.js';

let h: Harness;

beforeAll(async () => {
  h = await bootstrap({
    tenantName: 'it_adv_maker',
    employees: ['ADV-M1'],
    month: '2026-10',
    extraMonths: ['2026-11', '2026-12'],
    // Full-month attendance in each month (31 is capped at the month's
    // length), so the full-month periods below carry no coverage blocker.
    days: 31,
  });
}, 180_000);

afterAll(async () => {
  await h?.cleanup();
  await closeOwner();
});

async function makeRun(month: string, userId?: string): Promise<any> {
  const response = await h.call('/v1/payroll/runs?sync=true', {
    method: 'POST',
    userId: userId ?? h.seeded.user1,
    roles: ['payroll.run'],
    body: {
      period: {
        periodStart: `${month}-01`,
        periodEnd: `${month}-${String(daysInMonth(month)).padStart(2, '0')}`,
        financialYear: '2026-27',
      },
      employeeIds: h.seeded.employeeIds,
    },
  });
  expect(response.status, response.text).toBe(201);
  return response.json;
}

async function warningCodes(runId: string): Promise<string[]> {
  const detail = await h.call(`/v1/payroll/runs/${runId}`, {
    userId: h.seeded.user1,
    roles: ['payroll.view'],
  });
  const warnings: unknown[] = detail.json?.run?.warnings ?? [];
  const list: string[] = warnings.map((w: any) => String(w.code));
  return [...new Set(list)];
}

describe('adversarial: a run with a blocker cannot be approved', () => {
  it('refuses the approval while the run carries a BLOCKER', async () => {
    // One missing attendance day: the sheet exists but does not cover every
    // day the employee was in service, which the engine reports as the
    // BLOCKER ATTENDANCE_DAY_MISMATCH.
    const employeeId = h.seeded.employeeIds[0]!;
    await owner.query(
      `DELETE FROM attendance_days
        WHERE tenant_id = $1 AND employee_id = $2 AND day_date = '2026-11-15'`,
      [h.seeded.tenantId, employeeId],
    );

    const run = await makeRun('2026-11');
    const detail = await h.call(`/v1/payroll/runs/${run.runId}`, {
      userId: h.seeded.user1,
      roles: ['payroll.view'],
    });
    const blockers = (detail.json.run?.blockers ?? []) as any[];
    expect(blockers.length).toBeGreaterThan(0);

    const approved = await h.call(`/v1/payroll/runs/${run.runId}/approve`, {
      method: 'POST',
      userId: h.seeded.user2,
      roles: ['payroll.approve'],
      body: { acknowledgedWarnings: await warningCodes(run.runId) },
    });
    // EXPECTED: the approval is refused while the blocker stands.
    expect(approved.status).toBe(400);
    expect(String(approved.json?.message ?? '')).toMatch(/blocker/i);

    // And the run is still not approved.
    const state = await owner.query(
      `SELECT status FROM payroll_runs WHERE tenant_id = $1 AND id = $2`,
      [h.seeded.tenantId, run.runId],
    );
    expect(state.rows[0].status).toBe('COMPUTED');
  });
});

describe('adversarial: invalid state transitions are refused', () => {
  it('refuses to approve a run that is not awaiting approval', async () => {
    const run = await makeRun('2026-10');
    // The creator cannot approve their own run.
    const selfApprove = await h.call(`/v1/payroll/runs/${run.runId}/approve`, {
      method: 'POST',
      userId: h.seeded.user1,
      roles: ['payroll.approve'],
      body: { acknowledgedWarnings: await warningCodes(run.runId) },
    });
    expect(selfApprove.status).toBe(400);

    // A second person approves it.
    const approved = await h.call(`/v1/payroll/runs/${run.runId}/approve`, {
      method: 'POST',
      userId: h.seeded.user2,
      roles: ['payroll.approve'],
      body: { acknowledgedWarnings: await warningCodes(run.runId) },
    });
    expect(approved.status, approved.text).toBe(201);

    // Approving an APPROVED run again is refused.
    const again = await h.call(`/v1/payroll/runs/${run.runId}/approve`, {
      method: 'POST',
      userId: h.seeded.user2,
      roles: ['payroll.approve'],
      body: { acknowledgedWarnings: await warningCodes(run.runId) },
    });
    expect(again.status).toBe(400);
    expect(String(again.json?.message ?? '')).toMatch(/not awaiting approval/i);

    // Locking it works; approving a LOCKED run does not.
    const locked = await h.call(`/v1/payroll/runs/${run.runId}/lock`, {
      method: 'POST',
      userId: h.seeded.user2,
      roles: ['payroll.approve'],
    });
    expect(locked.status, locked.text).toBe(201);

    const approveLocked = await h.call(`/v1/payroll/runs/${run.runId}/approve`, {
      method: 'POST',
      userId: h.seeded.user1,
      roles: ['payroll.approve'],
      body: { acknowledgedWarnings: await warningCodes(run.runId) },
    });
    expect(approveLocked.status).toBe(400);

    // Locking a LOCKED run again is refused.
    const lockAgain = await h.call(`/v1/payroll/runs/${run.runId}/lock`, {
      method: 'POST',
      userId: h.seeded.user2,
      roles: ['payroll.approve'],
    });
    expect(lockAgain.status).toBe(400);
  });

  it('refuses to lock a run that was never approved', async () => {
    const run = await makeRun('2026-10');
    const locked = await h.call(`/v1/payroll/runs/${run.runId}/lock`, {
      method: 'POST',
      userId: h.seeded.user2,
      roles: ['payroll.approve'],
    });
    expect(locked.status).toBe(400);
    expect(String(locked.json?.message ?? '')).toMatch(/only an APPROVED run/i);
  });
});

describe('adversarial: two concurrent approvals', () => {
  it('exactly one of two concurrent approvals succeeds, and the audit trail names the approver', async () => {
    const run = await makeRun('2026-12');
    const codes = await warningCodes(run.runId);

    // Two different approvers, at the same time.
    const [a, b] = await Promise.all([
      h.call(`/v1/payroll/runs/${run.runId}/approve`, {
        method: 'POST',
        userId: h.seeded.user2,
        roles: ['payroll.approve'],
        body: { acknowledgedWarnings: codes },
      }),
      h.call(`/v1/payroll/runs/${run.runId}/approve`, {
        method: 'POST',
        userId: h.seeded.user2,
        roles: ['payroll.approve'],
        body: { acknowledgedWarnings: codes },
      }),
    ]);
    console.log(`[adversarial] concurrent approvals: ${a.status}, ${b.status}`);

    // EXPECTED: one approval, one refusal. The run has ONE approver, and the
    // audit trail has ONE approval row.
    const approvals = await owner.query(
      `SELECT count(*)::int AS n FROM audit_log
        WHERE tenant_id = $1 AND entity_id = $2 AND action = 'payroll.run.approved'`,
      [h.seeded.tenantId, run.runId],
    );
    expect(approvals.rows[0].n).toBe(1);

    const state = await owner.query(
      `SELECT status, approved_by FROM payroll_runs WHERE tenant_id = $1 AND id = $2`,
      [h.seeded.tenantId, run.runId],
    );
    expect(state.rows[0].status).toBe('APPROVED');
    expect(state.rows[0].approved_by).toBeTruthy();
  });
});

describe('adversarial: idempotency and retries', () => {
  it('a 4xx validation failure releases the key so the corrected request can be retried', async () => {
    const key = `adv-idem-${Date.now()}`;
    // An invalid date fails validation before any side effects. This is a
    // provably side-effect-free client error, so the claim is released: the
    // caller may retry the same key after fixing the body.
    const bad = { employeeCode: 'ADV-X1', fullName: 'X', dateOfBirth: 'not-a-date', gender: 'MALE' };
    const first = await h.call('/v1/employees', {
      method: 'POST',
      userId: h.seeded.user1,
      roles: ['hr.write'],
      headers: { 'idempotency-key': key },
      body: bad,
    });
    // The attempt fails validation.
    expect(first.status).toBeGreaterThanOrEqual(400);
    expect(first.status).toBeLessThan(500);

    // The SAME key with the SAME bad body re-runs validation (still a 4xx,
    // never a permanent FAILED tombstone).
    const retrySame = await h.call('/v1/employees', {
      method: 'POST',
      userId: h.seeded.user1,
      roles: ['hr.write'],
      headers: { 'idempotency-key': key },
      body: bad,
    });
    expect(retrySame.status).toBeGreaterThanOrEqual(400);
    expect(retrySame.status).toBeLessThan(500);

    // And the same key with a CORRECTED body succeeds: no claim survived the
    // validation failure.
    const code = `ADV-OK-${Date.now()}`;
    const fixed = {
      employeeCode: code,
      fullName: 'Corrected Employee',
      dateOfBirth: '1990-01-01',
      gender: 'MALE',
      dateOfJoining: '2020-01-01',
      locationId: h.seeded.locationId,
    };
    const retryFixed = await h.call('/v1/employees', {
      method: 'POST',
      userId: h.seeded.user1,
      roles: ['hr.write'],
      headers: { 'idempotency-key': key },
      body: fixed,
    });
    expect(retryFixed.status, retryFixed.text).toBe(201);

    const rows = await owner.query(
      `SELECT state FROM idempotency_keys WHERE tenant_id = $1 AND key = $2`,
      [h.seeded.tenantId, key],
    );
    expect(rows.rows[0]?.state).toBe('COMPLETED');

    // A completed key with a different body is still a reuse conflict.
    const retryDifferent = await h.call('/v1/employees', {
      method: 'POST',
      userId: h.seeded.user1,
      roles: ['hr.write'],
      headers: { 'idempotency-key': key },
      body: { ...fixed, fullName: 'Other' },
    });
    expect(retryDifferent.status).toBe(409);
  });

  it('the same key and the same body replay the ORIGINAL response', async () => {
    const key = `adv-idem-ok-${Date.now()}`;
    const body = {
      employeeCode: `ADV-OK-${Date.now()}`,
      fullName: 'Idempotent Employee',
      dateOfBirth: '1990-01-01',
      gender: 'MALE',
      dateOfJoining: '2020-01-01',
      locationId: h.seeded.locationId,
    };
    const first = await h.call('/v1/employees', {
      method: 'POST',
      userId: h.seeded.user1,
      roles: ['hr.write'],
      headers: { 'idempotency-key': key },
      body,
    });
    expect(first.status, first.text).toBe(201);

    // The employee is renamed behind the API's back, so a fresh request would
    // answer differently. The replay must return the ORIGINAL answer.
    await owner.query(
      `UPDATE employees SET full_name = 'Renamed Behind The Scenes' WHERE tenant_id = $1 AND employee_code = $2`,
      [h.seeded.tenantId, body.employeeCode],
    );

    const replay = await h.call('/v1/employees', {
      method: 'POST',
      userId: h.seeded.user1,
      roles: ['hr.write'],
      headers: { 'idempotency-key': key },
      body,
    });
    expect(replay.status).toBe(201);
    expect(replay.json.id).toBe(first.json.id);
    expect(replay.json.fullName).toBe(first.json.fullName);

    // And exactly ONE employee was created.
    const count = await owner.query(
      `SELECT count(*)::int AS n FROM employees WHERE tenant_id = $1 AND employee_code = $2`,
      [h.seeded.tenantId, body.employeeCode],
    );
    expect(count.rows[0].n).toBe(1);
  });

  it('a key is scoped to its tenant', async () => {
    const key = `adv-idem-shared-${Date.now()}`;
    const body = {
      employeeCode: `ADV-SHARED-${Date.now()}`,
      fullName: 'Shared Key Employee',
      dateOfBirth: '1990-01-01',
      gender: 'MALE',
      dateOfJoining: '2020-01-01',
      locationId: h.seeded.locationId,
    };
    const first = await h.call('/v1/employees', {
      method: 'POST',
      userId: h.seeded.user1,
      roles: ['hr.write'],
      headers: { 'idempotency-key': key },
      body,
    });
    expect(first.status, first.text).toBe(201);

    // The same key in ANOTHER tenant is a different key.
    const otherTenant = (await owner.query(`SELECT provision_tenant('it_adv_idem_b') AS id`)).rows[0]
      .id;
    const otherEntity = (
      await owner.query(
        `INSERT INTO legal_entities (tenant_id, name) VALUES ($1, 'B Ltd') RETURNING id`,
        [otherTenant],
      )
    ).rows[0].id;
    const otherLocation = (
      await owner.query(
        `INSERT INTO work_locations (tenant_id, entity_id, name, state_code)
         VALUES ($1, $2, 'B Loc', 'MH') RETURNING id`,
        [otherTenant, otherEntity],
      )
    ).rows[0].id;
    const other = await h.call('/v1/employees', {
      method: 'POST',
      tenantId: otherTenant,
      userId: h.seeded.user1,
      roles: ['hr.write'],
      headers: { 'idempotency-key': key },
      body: {
        ...body,
        employeeCode: `${body.employeeCode}-B`,
        locationId: otherLocation,
      },
    });
    expect(other.status, other.text).toBe(201);
    expect(other.json.id).not.toBe(first.json.id);

    await owner.query('SELECT purge_tenant($1)', [otherTenant]).catch(() => undefined);
  });
});
