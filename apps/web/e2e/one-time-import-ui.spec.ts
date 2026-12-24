import { test, expect } from '@playwright/test';
import pg from 'pg';
import writeXlsxFile from 'write-excel-file/node';
import { API_BASE, loadContext, login, createEmployee } from './helper';

/**
 * One-time entries Excel upload card on /payroll: preview writes nothing,
 * commit writes with exact wage character, and a re-import creates nothing new.
 */
test('payroll page one-time upload previews, commits once, and re-imports zero new entries', async ({ page }) => {
  const ctx = loadContext('one-time-import-ui');
  await login(page, ctx);

  const { code } = await createEmployee(page, 'OTI', 'OneTime UI Person');

  const owner = new pg.Client({
    connectionString: process.env.DATABASE_URL ?? 'postgres://postgres:hrms_dev_only@localhost:55432/hrms',
  });
  await owner.connect();
  let periodId = '';
  try {
    const p = await owner.query(
      `INSERT INTO payroll_periods (tenant_id, year, month, start_date, end_date, period_key, label)
       VALUES ($1, 2026, 11, '2026-11-01', '2026-11-30', '2026-11-01/2026-11-30', 'November 2026')
       ON CONFLICT (tenant_id, period_key) DO UPDATE SET label = EXCLUDED.label
       RETURNING id`,
      [ctx.tenantId],
    );
    periodId = p.rows[0].id;
  } finally {
    await owner.end();
  }

  const rows = [
    ['Emp Code', 'Incentive', 'Advance'],
    [code, 1500, 200],
  ];
  const buffer = await writeXlsxFile(
    rows.map((r) =>
      r.map((v) => (typeof v === 'number' ? { type: Number, value: v } : { type: String, value: String(v) })),
    ),
  ).toBuffer();
  const filePayload = {
    name: 'one-time.xlsx',
    mimeType: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
    buffer: Buffer.from(buffer),
  };

  await page.goto('/payroll');
  await page.getByLabel('Payroll period for one-time upload', { exact: true }).selectOption(periodId);
  await page.getByLabel('One-time entries Excel file', { exact: true }).setInputFiles(filePayload);

  await page.getByRole('button', { name: 'Preview one-time upload', exact: true }).click();
  await expect(page.getByLabel('One-time preview summary')).toContainText('Planned new entries: 2');

  // Preview wrote nothing to one_time_entries yet.
  const listUrl = `${API_BASE}/v1/payroll/one-time-entries?periodId=${periodId}`;
  const devHeaders = { 'x-tenant-id': ctx.tenantId, 'x-user-id': ctx.userId, 'x-roles': 'payroll.view,payroll.run' };
  const before = await (await page.request.get(listUrl, { headers: devHeaders })).json();
  expect(before.items).toHaveLength(0);

  await page.getByRole('button', { name: 'Commit one-time upload', exact: true }).click();
  await expect(page.getByRole('status').filter({ hasText: 'One-time upload committed' })).toBeVisible();
  const after = await (await page.request.get(listUrl, { headers: devHeaders })).json();
  expect(after.items).toHaveLength(2);
  const inc = after.items.find((i: any) => i.code === 'INCENTIVE');
  expect(String(inc.amountPaisa)).toBe('150000');
  expect(inc.wageCharacter).toBe('SPECIAL_ALLOWANCE');

  // Re-preview the same file and commit again -> 0 new entries.
  await page.getByRole('button', { name: 'Preview one-time upload', exact: true }).click();
  await expect(page.getByLabel('One-time preview summary')).toContainText('Planned new entries: 0');
  await expect(page.getByLabel('One-time preview summary')).toContainText('Already existing: 2');
  await page.getByRole('button', { name: 'Commit one-time upload', exact: true }).click();
  await expect(page.getByRole('status').filter({ hasText: 'One-time upload committed: 0 new entries' })).toBeVisible();
  const finalList = await (await page.request.get(listUrl, { headers: devHeaders })).json();
  expect(finalList.items).toHaveLength(2);
});
