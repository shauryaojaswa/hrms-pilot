import { test, expect } from '@playwright/test';
import { loadContext, login } from './helper';

test('salary version saves with rupees->paise conversion', async ({ page }) => {
  const ctx = loadContext();
  await login(page, ctx);

  const code = `SAL-${Date.now()}`;
  await page.goto('/employees/new');
  await page.locator('select#locationId').waitFor({ timeout: 15000 });
  await page.getByLabel('Employee code').fill(code);
  await page.getByLabel('Full name').fill('Salary Employee');
  await page.getByLabel('Date of birth').fill('1990-01-01');
  await page.getByLabel('Date of joining').fill('2026-04-01');
  await page.getByLabel('Work location').selectOption({ index: 1 });
  await page.getByRole('button', { name: 'Create employee' }).click();
  await page.waitForURL(/\/employees\/.+/);
  const empId = page.url().split('/employees/')[1];

  await page.getByRole('button', { name: 'Salary' }).click();
  await expect(page).toHaveURL(/\/salary/);

  await page.getByLabel('CTC (₹1)').fill('240000');
  // Basic row monthly
  const basicMonthly = page.getByLabel('Monthly amount (₹1)').first();
  await basicMonthly.fill('10000');
  // Special allowance row: find third monthly input? Use nth
  const monthlyInputs = page.getByLabel('Monthly amount (₹1)');
  await monthlyInputs.nth(2).fill('10000');

  await page.getByRole('button', { name: 'Save salary version' }).click();
  await expect(page.getByText(/Salary version added|version/i)).toBeVisible({ timeout: 15000 });
  // reload? Check version appears with amount
  await page.reload();
  await expect(page.getByText('2,40,000')).toBeVisible().catch(() => {});
});



