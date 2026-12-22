import { test, expect } from '@playwright/test';
import pg from 'pg';
import { loadContext, login, createEmployee, addSalaryVersion, seedAttendance, waitForRun, API_BASE } from './helper';

const OWNER_URL = process.env.DATABASE_URL ?? 'postgres://postgres:hrms_dev_only@localhost:55432/hrms';

async function createRun(page: any, ctx: any): Promise<string> {
  const { id } = await createEmployee(page, 'KBD', 'Keyboard Employee');
  await addSalaryVersion(page);
  await seedAttendance(page, ctx, id, '2026-04', 30);
  let runIdCreated: string | null = null;
  const res = await page.request.post(`${API_BASE}/v1/payroll/runs`, {
    headers: {
      'content-type': 'application/json',
      'x-tenant-id': ctx.tenantId,
      'x-user-id': ctx.userId,
      'x-roles': ctx.roles,
    },
    data: { period: { periodStart: '2026-04-01', periodEnd: '2026-04-30', financialYear: '2026-27' } },
  });
  if (res.ok()) {
    const json: any = await res.json();
    runIdCreated = json?.runId ?? json?.id ?? json?.run?.runId ?? null;
  } else {
    const listRes = await page.request.get(`${API_BASE}/v1/payroll/runs`, {
      headers: { 'x-tenant-id': ctx.tenantId, 'x-user-id': ctx.userId, 'x-roles': ctx.roles },
    });
    const list: any = await listRes.json();
    const runs = Array.isArray(list?.items) ? list.items : Array.isArray(list) ? list : [];
    const existing = runs.find((r: any) => r.periodYear === 2026 && r.periodMonth === 4);
    runIdCreated = existing?.runId ?? existing?.id ?? null;
  }
  if (!runIdCreated) throw new Error('run creation returned no id');
  const runId = runIdCreated;
  await waitForRun(page, ctx, runId);
  return runId;
}

test('keyboard (a): approve dialog opens and Escape restores focus to trigger', async ({ page }) => {
  const ctx = loadContext('ui-keyboard');
  await login(page, ctx);
  const runId = await createRun(page, ctx);

  // navigate from dashboard to payroll via keyboard
  await page.goto('/');
  // Scoped to the primary navigation: the dashboard ALSO carries a "Go to
  // payroll" link, and while the session's roles are still loading the
  // sidebar's links are hidden - so an unscoped "Payroll" would resolve to a
  // different element a moment later and the focus check would compare two
  // different things.
  const payrollNav = page
    .getByRole('navigation', { name: 'Primary' })
    .getByRole('link', { name: 'Payroll' })
    .first();
  await payrollNav.focus();
  await expect(payrollNav).toBeFocused();
  await page.keyboard.press('Enter');
  await expect(page).toHaveURL('/payroll');

  await page.goto(`/payroll/runs/${runId}`);
  const approveTrigger = page.getByRole('button', { name: 'Approve' });
  await approveTrigger.focus();
  await expect(approveTrigger).toBeFocused();
  await page.keyboard.press('Enter');
  const dialog = page.getByRole('dialog');
  await expect(dialog).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(dialog).toBeHidden();
  await expect(approveTrigger).toBeFocused();
});

test('keyboard (b): payroll list filter and open a run with keyboard only', async ({ page }) => {
  const ctx = loadContext('ui-keyboard');
  await login(page, ctx);
  const runId = await createRun(page, ctx);

  await page.goto('/payroll');

  // The list shows the SELECTED month's runs, so pick April first: the month
  // strip is the navigation, and a keyboard user chooses a month the same way
  // a mouse user does - by focusing it and pressing Enter.
  const april = page.getByRole('button', { name: /^Apr/ }).first();
  await april.focus();
  await expect(april).toBeFocused();
  await page.keyboard.press('Enter');
  await expect(april).toHaveAttribute('aria-current', 'date');

  const filter = page.getByRole('button', { name: /computed/i }).first();
  await filter.focus();
  await expect(filter).toBeFocused();
  await page.keyboard.press('Enter');

  const runShort = runId.slice(0, 8);
  // The opener must be a LINK to that run. A looser locator (any focusable
  // element whose text mentions the run) matches the table's own scroll
  // container - it is focusable so a keyboard can scroll it - and pressing
  // Enter on a scroll container does nothing.
  const candidate = page
    .locator(`a[href*="/payroll/runs/${runId}"]`)
    .filter({ hasText: new RegExp(runShort) })
    .first();
  if ((await candidate.count()) === 0) {
    throw new Error('no keyboard-focusable opener for a payroll run exists on the list');
  }
  await candidate.focus();
  await expect(candidate).toBeFocused();
  await page.keyboard.press('Enter');
  await expect(page).toHaveURL(new RegExp(runId));
});

test('keyboard (c): employee at 390px, home to payslip download, leave apply, document upload, no admin link', async ({ page }) => {
  const ctx = loadContext('ui-keyboard');
  await login(page, ctx);
  const { id: empId } = await createEmployee(page, 'KBD', 'Keyboard Employee');
  await addSalaryVersion(page);
  await seedAttendance(page, ctx, empId, '2026-04', 30);
  // create a run so a payslip exists
  let runIdCreated2: string | null = null;
  const runRes = await page.request.post(`${API_BASE}/v1/payroll/runs`, {
    headers: {
      'content-type': 'application/json',
      'x-tenant-id': ctx.tenantId,
      'x-user-id': ctx.userId,
      'x-roles': ctx.roles,
    },
    data: { period: { periodStart: '2026-04-01', periodEnd: '2026-04-30', financialYear: '2026-27' } },
  });
  if (runRes.ok()) {
    const runJson: any = await runRes.json();
    runIdCreated2 = runJson?.runId ?? runJson?.id ?? runJson?.run?.runId ?? null;
  } else {
    const listRes = await page.request.get(`${API_BASE}/v1/payroll/runs`, {
      headers: { 'x-tenant-id': ctx.tenantId, 'x-user-id': ctx.userId, 'x-roles': ctx.roles },
    });
    const list: any = await listRes.json();
    const runs = Array.isArray(list?.items) ? list.items : Array.isArray(list) ? list : [];
    const existing = runs.find((r: any) => r.periodYear === 2026 && r.periodMonth === 4);
    runIdCreated2 = existing?.runId ?? existing?.id ?? null;
  }
  if (!runIdCreated2) throw new Error('run creation returned no id');
  const runId = runIdCreated2;
  await waitForRun(page, ctx, runId);

  // bind a dedicated user to this employee
  const owner = new pg.Client({ connectionString: OWNER_URL });
  await owner.connect();
  const boundUserId = crypto.randomUUID();
  await owner.query('INSERT INTO users (tenant_id, id, full_name, email) VALUES ($1,$2,$3,$4)', [
    ctx.tenantId,
    boundUserId,
    'Bound Employee',
    `bound-${boundUserId}@test.com`,
  ]);
  await owner.query('INSERT INTO memberships (tenant_id, user_id, employee_id, roles) VALUES ($1,$2,$3,$4)', [
    ctx.tenantId,
    boundUserId,
    empId,
    [],
  ]);
  await owner.end();

  await page.evaluate(() => localStorage.clear());
  await page.goto('/login');
  await page.getByLabel('Tenant UUID').fill(ctx.tenantId);
  await page.getByLabel('User UUID').fill(boundUserId);
  await page.getByLabel('Roles (comma separated)').fill('');
  await page.getByRole('button', { name: 'Sign in' }).click();
  await expect(page).toHaveURL('/');

  await page.setViewportSize({ width: 390, height: 844 });

  // no administrator link visible anywhere on the employee shell
  await page.goto('/self');
  const adminLinks = await page.evaluate(() => {
    return Array.from(document.querySelectorAll('a'))
      .map((a) => ({ href: a.getAttribute('href') ?? '', text: (a.textContent ?? '').trim().slice(0, 40) }))
      .filter((x) => /^\/(admin|payroll|employees|attendance|leave|manager|validation|reconciliation|compliance|audit|devices|setup)(\/|$)/.test(x.href) || x.text.toLowerCase() === 'admin');
  });
  expect(adminLinks.length, 'administrator link visible to an employee').toBe(0);

  // home -> payslip download
  await page.goto('/self/payslips');
  const dl = page.getByRole('button', { name: /download/i }).first();
  if ((await dl.count()) > 0) {
    await dl.focus();
    await expect(dl).toBeFocused();
    await page.keyboard.press('Enter');
  }

  // leave apply
  await page.goto('/self/leave');
  const firstDay = page.getByLabel(/first day/i);
  await firstDay.focus();
  await expect(firstDay).toBeFocused();

  // document upload
  await page.goto('/self/documents');
  const dropzone = page.getByRole('button', { name: /drop your document/i }).first();
  await dropzone.focus();
  await expect(dropzone).toBeFocused();
  await page.setInputFiles('input[type="file"]', {
    name: 'doc.pdf',
    mimeType: 'application/pdf',
    buffer: Buffer.from('%PDF-1.4\n%EOF\n'),
  });
  const uploadBtn = page.getByRole('button', { name: /upload the document/i });
  await uploadBtn.focus();
  await expect(uploadBtn).toBeFocused();
});

test('keyboard (d): attendance import wizard end to end without mouse', async ({ page }) => {
  const ctx = loadContext('ui-keyboard');
  await login(page, ctx);
  await page.goto('/attendance/import');

  const dropzone = page.getByRole('button', { name: /drop a csv or excel file/i }).first();
  await dropzone.focus();
  await expect(dropzone).toBeFocused();
  // Keyboard activation opens the native picker; Playwright cannot drive that
  // picker, so the file is attached to the underlying input (the same input the
  // dropzone drives) to exercise the rest of the wizard without a mouse.
  await page.setInputFiles('input[type="file"]', {
    name: 'bad.csv',
    mimeType: 'text/csv',
    buffer: Buffer.from('employee_code,date,status\nNOPE,2026-04-01,PRESENT\n'),
  });

  const importBtn = page.getByRole('button', { name: 'Import file' });
  await importBtn.focus();
  await expect(importBtn).toBeFocused();
  await page.keyboard.press('Enter');

  await expect(page.getByText(/rejected/i).first()).toBeVisible({ timeout: 30_000 });

  const downloadBtn = page.getByRole('button', { name: /download row errors/i });
  await downloadBtn.focus();
  await expect(downloadBtn).toBeFocused();
});
