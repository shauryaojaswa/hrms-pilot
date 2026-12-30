import { test, expect } from '@playwright/test';
import { loadContext, login, saveInDialog, createEmployee } from './helper';

test('add employee through UI and detail', async ({ page }) => {
  const ctx = loadContext('employees');
  await login(page, ctx);

  const { code } = await createEmployee(page, 'E2E', 'E2E Employee');
  // The code appears twice on the detail page (title and a mono field) - an
  // exact match keeps the locator unambiguous.
  await expect(page.getByText(code, { exact: true }).first()).toBeVisible();

  // Bank accounts live on the merged Documents tab (moved off Overview).
  await expect(page.getByRole('heading', { name: 'Bank accounts' })).toHaveCount(0);
  await page.getByRole('link', { name: 'Documents', exact: true }).click();
  await expect(page).toHaveURL(/\/documents$/);

  // Bank account: the number is masked, never shown in full.
  await page.getByRole('button', { name: 'Add account' }).first().click();
  await page.getByLabel('Account holder').fill('E2E Employee');
  await page.getByLabel('Account number').fill('123456789012');
  await page.getByLabel('IFSC').fill('HDFC0001234');
  await saveInDialog(page);
  // The last four digits and nothing else: 123456789012 masks to ****9012.
  // The masked number appears in the Bank accounts card and again in the
  // onboarding checklist's bank-account row, so match the first occurrence.
  await expect(page.getByText(/\*{4}\d{4}/).first()).toBeVisible();
  await expect(page.getByText('123456789012')).toHaveCount(0);
});
