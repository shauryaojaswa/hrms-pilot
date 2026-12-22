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

  // Editing used to 404: the screen sent PATCH and the API had no PATCH route.
  const renamedDept = `${deptName} renamed`;
  await page.getByRole('row').filter({ hasText: deptName }).getByRole('button', { name: 'Edit' }).click();
  await page.getByRole('dialog').getByLabel('Name').fill(renamedDept);
  await saveInDialog(page);
  await expect(page.getByRole('dialog')).toBeHidden({ timeout: 15_000 });
  await expect(page.getByText(renamedDept, { exact: true }).first()).toBeVisible();

  const desigName = `E2E Desig ${Date.now()}`;
  await page.goto('/setup/designations');
  await page.getByRole('button', { name: /New designation/i }).first().click();
  const desigDialog = page.getByRole('dialog');
  await desigDialog.getByLabel('Name').fill(desigName);
  await saveInDialog(page);
  await expect(desigDialog).toBeHidden({ timeout: 15_000 });
  await expect(page.getByText(desigName, { exact: true }).first()).toBeVisible();

  const renamedDesig = `${desigName} renamed`;
  await page.getByRole('row').filter({ hasText: desigName }).getByRole('button', { name: 'Edit' }).click();
  await page.getByRole('dialog').getByLabel('Name').fill(renamedDesig);
  await saveInDialog(page);
  await expect(page.getByRole('dialog')).toBeHidden({ timeout: 15_000 });
  await expect(page.getByText(renamedDesig, { exact: true }).first()).toBeVisible();
});
