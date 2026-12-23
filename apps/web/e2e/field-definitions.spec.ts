import { expect, test } from '@playwright/test';
import { loadContext, login } from './helper';

/**
 * A COMPANY ADDS A FIELD IN THE UI.
 *
 * Proves: the setup screen creates a custom field through the real API, it
 * appears in the table (and is visible on the new-employee form), and
 * retiring it sets active=false (hidden on the form, kept in the catalogue).
 */

test('creating and retiring a company field definition in the UI', async ({ page }) => {
  const ctx = loadContext('field-definitions');
  await login(page, ctx);
  await page.goto('/setup/employee-fields');

  await expect(page.getByRole('heading', { name: 'Employee fields', exact: true })).toBeVisible();
  // The 16 system fields are listed.
  await expect(page.getByRole('cell', { name: 'full_name' })).toBeVisible();

  await page.getByLabel('Field key', { exact: true }).fill('shirt_size');
  await page.getByLabel('Field label', { exact: true }).fill('Shirt size');
  await page.getByLabel('Field data type', { exact: true }).selectOption('SELECT');
  await page.getByLabel('Options (comma separated)', { exact: true }).fill('S, M, L, XL');
  await page.getByRole('button', { name: 'Create field' }).click();

  await expect(page.getByRole('cell', { name: 'shirt_size', exact: true })).toBeVisible();

  // It shows on the manual form for this company.
  await page.goto('/employees/new');
  await expect(page.getByLabel('Shirt size')).toBeVisible({ timeout: 15_000 });

  // Retire it back on the fields screen and confirm it leaves the form.
  await page.goto('/setup/employee-fields');
  const activeToggle = page.getByRole('checkbox', { name: 'Active Shirt size' });
  await expect(activeToggle).toBeChecked();
  await activeToggle.click();
  await expect(page.getByRole('checkbox', { name: 'Active Shirt size' })).not.toBeChecked();

  await page.goto('/employees/new');
  await expect(page.getByLabel('Employee code')).toBeVisible();
  await expect(page.getByLabel('Shirt size')).toHaveCount(0);
});
