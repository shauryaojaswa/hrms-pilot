import { test, expect } from '@playwright/test';
import { loadContext, login, saveInDialog } from './helper';

test('add employee through UI and detail', async ({ page }) => {
  const ctx = loadContext();
  await login(page, ctx);

  const code = `E2E-${Date.now()}`;
  await page.goto('/employees/new');
  await page.locator('select#locationId').waitFor({ timeout: 15_000 });
  await page.getByLabel('Employee code').fill(code);
  await page.getByLabel('Full name').fill('E2E Employee');
  await page.getByLabel('Date of birth').fill('1990-01-01');
  await page.getByLabel('Date of joining').fill('2026-04-01');
  await page.getByLabel('Work location').selectOption({ index: 1 });
  await page.getByRole('button', { name: 'Create employee' }).first().click();

  await expect(page).toHaveURL(/\/employees\/.+/);
  // The code appears twice on the detail page (title and a mono field) —
  // an exact match keeps the locator unambiguous.
  await expect(page.getByText(code, { exact: true }).first()).toBeVisible();

  // Bank account: the number is masked, never shown in full.
  await page.getByRole('button', { name: 'Add account' }).first().click();
  await page.getByLabel('Account holder').fill('E2E Employee');
  await page.getByLabel('Account number').fill('123456789012');
  await page.getByLabel('IFSC').fill('HDFC0001234');
  await saveInDialog(page);
  await expect(page.getByText(/\*{4}1234/)).toBeVisible();
  await expect(page.getByText('123456789012')).toHaveCount(0);
});
