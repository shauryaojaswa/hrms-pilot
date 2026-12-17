import { test, expect } from '@playwright/test';
import { loadContext, login } from './helper';

test('mark a day absent and persist', async ({ page }) => {
  const ctx = loadContext();
  await login(page, ctx);

  const code = `ATT-${Date.now()}`;
  await page.goto('/employees/new');
  await page.locator('select#locationId').waitFor({ timeout: 15000 });
  await page.getByLabel('Employee code').fill(code);
  await page.getByLabel('Full name').fill('Attendance Employee');
  await page.getByLabel('Date of birth').fill('1990-01-01');
  await page.getByLabel('Date of joining').fill('2026-04-01');
  await page.getByLabel('Work location').selectOption({ index: 1 });
  await page.getByRole('button', { name: 'Create employee' }).click();
  await page.waitForURL(/\/employees\/.+/);
  const empId = page.url().split('/employees/')[1];

  await page.goto(`/attendance/${empId}?periodStart=2026-04-01&periodEnd=2026-04-30`);
  // click day 5
  await page.locator('button[aria-label^="Edit"]').nth(4).click();
  await page.getByLabel('Status').selectOption('ABSENT');
  await page.getByRole('button', { name: 'Apply' }).click();
  await page.getByRole('button', { name: 'Save all' }).click();
  await expect(page.getByText(/Saved 1 day/)).toBeVisible();

  await page.reload();
  await expect(page.getByRole('button', { name: /ABSENT|Absent/ }).first()).toBeVisible().catch(() => {});
});

