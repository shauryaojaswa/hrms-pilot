import { statSync } from 'node:fs';
import { test, expect } from '@playwright/test';
import writeXlsxFile from 'write-excel-file/node';
import { API_BASE, loadContext, login } from './helper';

/**
 * The onboarding workbook import, end to end.
 *
 * A REAL `.xlsx` is built here and handed to the browser: the API reads the
 * bytes, so a fixture string would not prove the upload path. The journey then
 * follows the three steps - preview (nothing written), commit (the write), and
 * a real download - and finally asks the API whether the employees exist,
 * because "the result card said 2" alone would not prove anything was written.
 */
test('previews and commits an onboarding workbook', async ({ page }) => {
  const ctx = loadContext('employee-import-v2');
  await login(page, ctx);

  const workbook = await writeXlsxFile(
    [
      ['Emp Code', 'Employee Name', 'DOJ'],
      ['IMPV2-1', 'First Person', '2026-01-10'],
      ['IMPV2-2', 'Second Person', '2026-01-10'],
    ],
    { sheet: 'Employees' },
  ).toBuffer();

  await page.goto('/employees/import-v2');
  await expect(page.getByRole('heading', { name: 'Import employees from a workbook' })).toBeVisible();

  await page.getByLabel('Workbook (.xlsx)').setInputFiles({
    name: 'onboarding.xlsx',
    mimeType: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
    buffer: workbook,
  });
  await page.getByLabel('Work location').selectOption({ index: 1 });
  await page.getByRole('button', { name: 'Preview workbook' }).click();

  // The staged plan: the create count is 2 and both codes are in the rows
  // table. Nothing has been written yet - the API stages the rows.
  const counts = page.getByRole('region', { name: 'Preview counts' });
  await expect(counts).toBeVisible({ timeout: 30_000 });
  const createCard = counts.locator('.card').filter({ hasText: 'To create' });
  await expect(createCard.getByText('2', { exact: true })).toBeVisible();
  await expect(page.getByRole('cell', { name: 'IMPV2-1' })).toBeVisible();
  await expect(page.getByRole('cell', { name: 'IMPV2-2' })).toBeVisible();

  await page.getByRole('button', { name: 'Commit import' }).click();

  // The outcome, not a toast: two employees were created and nothing failed.
  const results = page.getByRole('region', { name: 'Commit results' });
  await expect(results).toBeVisible({ timeout: 30_000 });
  const createdCard = results.locator('.card').filter({ hasText: 'Created' });
  await expect(createdCard.getByText('2', { exact: true })).toBeVisible();

  // The rows workbook is a real file, not a dead button.
  const downloadPromise = page.waitForEvent('download');
  await page.getByRole('button', { name: 'Download all rows (Excel)' }).click();
  const download = await downloadPromise;
  expect(download.suggestedFilename()).toContain('.xlsx');
  const savedPath = await download.path();
  if (!savedPath) throw new Error('the downloaded workbook has no path on disk');
  expect(statSync(savedPath).size).toBeGreaterThan(0);

  // And the import really wrote: the employees list knows both codes. The
  // search matches the code, and the dev headers are the same identity the
  // browser signed in with.
  const response = await fetch(`${API_BASE}/v1/employees?search=IMPV2`, {
    headers: {
      'x-tenant-id': ctx.tenantId,
      'x-user-id': ctx.userId,
      'x-roles': ctx.roles,
    },
  });
  expect(response.ok).toBe(true);
  const body = (await response.json()) as {
    items: Array<{ employeeCode: string; fullName: string }>;
  };
  const byCode = new Map(body.items.map((item) => [item.employeeCode, item.fullName]));
  expect(byCode.get('IMPV2-1')).toBe('First Person');
  expect(byCode.get('IMPV2-2')).toBe('Second Person');
});
