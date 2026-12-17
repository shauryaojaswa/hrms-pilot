import { test, expect } from '@playwright/test';
import { loadContext, login, saveInDialog } from './helper';

test('create department and designation through UI', async ({ page }) => {
  const ctx = loadContext('setup');
  await login(page, ctx);

  const deptName = `E2E Dept ${Date.now()}`;
  await page.goto('/setup/departments');
  // The page header and the empty state both carry the button; the header one
  // is the first in the DOM.
  await page.getByRole('button', { name: /New department/i }).first().click();
  const deptDialog = page.getByRole('dialog');
  await deptDialog.getByLabel('Name').fill(deptName);
  await saveInDialog(page);
  await expect(deptDialog).toBeHidden({ timeout: 15_000 });
  await expect(page.getByText(deptName, { exact: true }).first()).toBeVisible();

  const desigName = `E2E Desig ${Date.now()}`;
  await page.goto('/setup/designations');
  await page.getByRole('button', { name: /New designation/i }).first().click();
  const desigDialog = page.getByRole('dialog');
  await desigDialog.getByLabel('Name').fill(desigName);
  await saveInDialog(page);
  await expect(desigDialog).toBeHidden({ timeout: 15_000 });
  await expect(page.getByText(desigName, { exact: true }).first()).toBeVisible();
});
