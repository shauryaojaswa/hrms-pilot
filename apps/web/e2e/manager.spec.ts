import { test, expect } from '@playwright/test';
import { loadContext, login, API_BASE } from './helper';
import pg from 'pg';

const OWNER_URL = process.env.DATABASE_URL ?? 'postgres://postgres:hrms_dev_only@localhost:55432/hrms';

test.describe('manager', () => {
  const ctx = loadContext('manager');

  test.beforeAll(async () => {
    const owner = new pg.Client({ connectionString: OWNER_URL });
    await owner.connect();
    try {
      // bind the journey user to a manager employee
      const mgrEmp = (await owner.query(
        `INSERT INTO employees (tenant_id, employee_code, full_name, date_of_birth, gender, date_of_joining, location_id, statutory_flags)
         VALUES ($1,'MGR-1','Manager One','1985-01-01','MALE','2019-01-01',$2,'{}'::jsonb) RETURNING id`,
        [ctx.tenantId, ctx.locationId],
      )).rows[0].id;
      await owner.query(`INSERT INTO users (id, tenant_id, email, full_name, status) VALUES ($1,$2,$3,'mgr','ACTIVE') ON CONFLICT (id) DO NOTHING`, [ctx.userId, ctx.tenantId, ctx.userId + '@test.com']);
      await owner.query(
        `INSERT INTO memberships (tenant_id, user_id, employee_id, roles, scopes)
         VALUES ($1,$2,$3,$4,'{}'::jsonb)
         ON CONFLICT (tenant_id,user_id) DO UPDATE SET employee_id=EXCLUDED.employee_id, roles=EXCLUDED.roles`,
        [ctx.tenantId, ctx.userId, mgrEmp, ctx.roles.split(',')],
      );

      const reportEmp = (await owner.query(
        `INSERT INTO employees (tenant_id, employee_code, full_name, date_of_birth, gender, date_of_joining, location_id, manager_id, statutory_flags)
         VALUES ($1,'REP-1','Report One','1990-01-01','MALE','2020-01-01',$2,$3,'{}'::jsonb) RETURNING id`,
        [ctx.tenantId, ctx.locationId, mgrEmp],
      )).rows[0].id;

      const lt = (await owner.query(
        `INSERT INTO leave_types (tenant_id, code, name) VALUES ($1,'CL','Casual') RETURNING id`,
        [ctx.tenantId],
      )).rows[0].id;

      // The report must HAVE the balance they are asking for: the approval
      // re-checks it and refuses an insufficient balance, which is the right
      // behaviour and not what this journey is about.
      await owner.query(
        `INSERT INTO leave_ledger (tenant_id, employee_id, leave_type_id, day_date, qty, reference_type)
         VALUES ($1,$2,$3,'2026-01-01',12,'ACCRUAL')`,
        [ctx.tenantId, reportEmp, lt],
      );

      await owner.query(
        `INSERT INTO leave_requests (tenant_id, employee_id, leave_type_id, start_date, end_date, days, status)
         VALUES ($1,$2,$3,'2026-04-01','2026-04-02',2,'PENDING')`,
        [ctx.tenantId, reportEmp, lt],
      );
    } finally {
      await owner.end();
    }
  });

  test('manager sees team and inbox, approves, and inbox empties', async ({ page }) => {
    await login(page, ctx);

    // The binding is inserted in beforeAll and the resolved scope is cached
    // for five seconds, so a request made immediately after the insert can
    // still see the scope as it was before it. Waiting for the REAL condition
    // - the team endpoint saying this caller is a manager - is the honest
    // way to make the journey deterministic.
    const deadline = Date.now() + 15_000;
    let isManager = false;
    while (Date.now() < deadline && !isManager) {
      const res = await page.request.get(`${API_BASE}/v1/manager/team`, {
        headers: { 'x-tenant-id': ctx.tenantId, 'x-user-id': ctx.userId, 'x-roles': ctx.roles },
      });
      if (res.ok()) isManager = (await res.json())?.isManager === true;
      if (!isManager) await new Promise((r) => setTimeout(r, 500));
    }
    expect(isManager, 'the manager binding must take effect').toBe(true);

    await page.goto('/manager');
    await expect(page.getByText('Manager One').or(page.getByText('Report One'))).toBeVisible({ timeout: 20_000 });
    await expect(page.getByText('Report One')).toBeVisible();
    // Scoped to the row that has the action AND the person: an unscoped
    // getByText('leave') matches the "Leave" link in the navigation, and
    // "the first table" is the TEAM, not the inbox. The inbox is grouped by
    // request type now, so the kind is the group heading and the row carries
    // the person - the row the journey needs is the one about its own report.
    const inboxRow = page
      .locator('tr', { has: page.getByRole('button', { name: 'Approve' }) })
      .filter({ hasText: 'Report One' })
      .first();
    await expect(inboxRow.getByText('Report One')).toBeVisible();
    // The group heading is the API's kind LABEL now ("Leave requests"), not the
    // raw kind ("leave").
    await expect(page.getByText('Leave requests', { exact: true }).first()).toBeVisible();

    // Approve is a CONFIRMED decision, and this one changes what people are
    // paid (a paid leave type), so it is confirmed TWICE: the first dialog asks
    // about the request, the second says the payroll will read it and makes the
    // person type APPROVE. Only the first dialog is open at a time - the code
    // closes it before opening the second, so one focus trap is ever active.
    await inboxRow.getByRole('button', { name: 'Approve', exact: true }).click();
    const first = page.getByRole('alertdialog');
    await expect(first).toBeVisible();
    await first.getByRole('button', { name: 'Approve', exact: true }).click();

    const second = page.getByRole('alertdialog');
    await expect(second).toBeVisible();
    await expect(second.getByText('This changes what people are paid')).toBeVisible();
    await second.getByRole('textbox').fill('APPROVE');
    await second.getByRole('button', { name: 'Approve and apply' }).click();

    await expect(page.getByText('Nothing pending')).toBeVisible({ timeout: 20_000 });
  });
});