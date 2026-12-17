import { test, expect } from '@playwright/test';
import { loadContext, login } from './helper';

test('salary version saves with rupees->paise conversion', async ({ page }) => {
  const ctx = loadContext();
  await login(page, ctx);

  const code = `SAL-${Date.now()}`;
  await page.goto('/employees/new');
  await page.locator('select#locationId').waitFor({ timeout: 15_000 });
  await page.getByLabel('Employee code').fill(code);
  await page.getByLabel('Full name').fill('Salary Employee');
  await page.getByLabel('Date of birth').fill('1990-01-01');
  await page.getByLabel('Date of joining').fill('2026-04-01');
  await page.getByLabel('Work location').selectOption({ index: 1 });
  await page.getByRole('button', { name: 'Create employee' }).first().click();
  await expect(page).toHaveURL(/\/employees\/.+/);

  await page.getByRole('button', { name: 'Salary' }).click();
  await expect(page).toHaveURL(/\/salary/);

  // The labels carry the rupee sign; match on the stable prefix.
  await page.getByLabel(/^CTC/).fill('240000');
  const monthlyInputs = page.getByLabel(/^Monthly amount/);
  await monthlyInputs.first().fill('10000');
  await monthlyInputs.nth(2).fill('10000');

  await page.getByRole('button', { name: 'Save salary version' }).first().click();
  await expect(page.getByText(/Salary version added|version saved|added/i).first()).toBeVisible({
    timeout: 15_000,
  });

  // The stored amount must be the paise value of the rupee amount entered:
  // ₹2,40,000 → 2,40,000,00 paise, and the UI must render ₹2,40,000.
  await page.reload();
  await expect(page.getByText('2,40,000').first()).toBeVisible({ timeout: 15_000 });
});
