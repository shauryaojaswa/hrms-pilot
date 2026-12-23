import { test, expect } from '@playwright/test';
import {
  loadContext,
  login,
  createEmployee,
  addSalaryVersion,
  seedAttendance,
  API_BASE,
} from './helper';

/**
 * The run-files card on a run page: the salary register and the per-day
 * views, downloaded for real.
 *
 * The run itself is arranged through the API (sync compute) so the journey
 * spends its assertions on the files: the card is its own named section, an
 * unlocked run is announced as a DRAFT before anything is downloaded, and
 * the downloaded filenames are the ones the API serves - the same facts a
 * payroll manager relies on to tell a draft from the final register.
 */
test('run files card downloads the salary register and the per-day day view', async ({ page }) => {
  const ctx = loadContext('run-exports');
  await login(page, ctx);

  const { id } = await createEmployee(page, 'EXP', 'Export Person');
  await addSalaryVersion(page);
  // The sheet must cover every day in service, or the engine refuses the run.
  await seedAttendance(page, ctx, id, '2026-04', 30);

  const createRes = await page.request.post(`${API_BASE}/v1/payroll/runs?sync=true`, {
    headers: {
      'content-type': 'application/json',
      'x-tenant-id': ctx.tenantId,
      'x-user-id': ctx.userId,
      'x-roles': ctx.roles,
    },
    data: {
      period: { periodStart: '2026-04-01', periodEnd: '2026-04-30', financialYear: '2026-27' },
      employeeIds: [id],
    },
  });
  expect(
    createRes.ok(),
    `run creation failed: ${createRes.status()} ${await createRes.text()}`,
  ).toBeTruthy();
  const created: any = await createRes.json();
  const runId: string = created?.runId ?? created?.id ?? created?.run?.runId;
  expect(runId).toBeTruthy();

  await page.goto(`/payroll/runs/${runId}`);

  // The card is its own section, named so it does not collide with the
  // header's "Exports" menu.
  await expect(page.getByRole('heading', { name: 'Run files' })).toBeVisible();
  // An unlocked run is a draft, and the card says so before any download.
  await expect(page.getByText('DRAFT - not final')).toBeVisible();

  // The salary register: a real workbook, named as a draft.
  const registerDownload = page.waitForEvent('download');
  await page.getByRole('button', { name: 'Download salary register (Excel)' }).click();
  const register = await registerDownload;
  const registerName = register.suggestedFilename();
  expect(registerName).toMatch(/\.xlsx$/);
  expect(registerName).toContain('-DRAFT');
  // The card reports what it saved: the browser's file dialog is not part of
  // the test.
  await expect(page.getByText(`Last downloaded: ${registerName}`)).toBeVisible();

  // The per-day day view: the detail behind the register, one row per day.
  const perDayDownload = page.waitForEvent('download');
  await page.getByRole('button', { name: 'Download per-day day view (Excel)' }).click();
  const perDay = await perDayDownload;
  const perDayName = perDay.suggestedFilename();
  expect(perDayName).toMatch(/\.xlsx$/);
  await expect(page.getByText(`Last downloaded: ${perDayName}`)).toBeVisible();
});
