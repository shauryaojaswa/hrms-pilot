import { test, expect } from '@playwright/test';
import writeXlsxFile from 'write-excel-file/node';
import { loadContext, login } from './helper';

test('resolves decision rows in the wizard then commits only the clean row', async ({ page }) => {
  const ctx = loadContext('employee-import-resolve-ui');
  await login(page, ctx);

  const workbook = await writeXlsxFile(
    [
      ['Emp Code', 'Employee Name', 'DOJ'],
      ['DUP-CODE', 'First Duplicate', '2026-01-10'],
      ['DUP-CODE', 'Second Duplicate', '2026-01-10'],
      ['CLEAN-1', 'Clean Person', '2026-01-10'],
    ],
    { sheet: 'Employee Master' },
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

  await expect(page.getByText('Rows needing your decision', { exact: true })).toBeVisible({ timeout: 30_000 });

  await page.getByRole('button', { name: 'Skip row 2', exact: true }).click();
  await page.getByRole('button', { name: 'Skip row 3', exact: true }).click();

  await expect(page.getByText('All decision rows resolved', { exact: true })).toBeVisible({ timeout: 30_000 });
  await expect(page.getByText('Rows needing your decision', { exact: true })).toHaveCount(0);

  await page.getByRole('button', { name: 'Commit import', exact: true }).click();

  const results = page.getByRole('region', { name: 'Commit results' });
  await expect(results).toBeVisible({ timeout: 60_000 });
  await expect(results.locator('.card').filter({ hasText: 'Created' }).getByText('1', { exact: true })).toBeVisible();
  await expect(
    results.locator('.card').filter({ hasText: 'Needs decision' }).getByText('0', { exact: true }),
  ).toBeVisible();
  await expect(results.locator('.card').filter({ hasText: 'Rejected' }).getByText('2', { exact: true })).toBeVisible();
});
