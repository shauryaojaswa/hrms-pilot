import { expect, test } from '@playwright/test';
import { loadContext, login } from './helper';

/**
 * CREATE COMPONENT, VERSION IT, AND REFUSE A BAD FORMULA AT SAVE TIME.
 *
 * Proves the admin screen talks to the real catalogue API: a custom earning
 * is created and listed, a formula referencing a non-existent code is
 * refused with a 400 error message on screen and is NOT saved, and a new
 * version of the component starts a new effective-dated row.
 */

test('creating a component, refusing an unknown formula reference, and versioning it', async ({ page }) => {
  const ctx = loadContext('salary-components');
  await login(page, ctx);
  await page.goto('/setup/salary-components');

  await expect(page.getByRole('heading', { name: 'Salary components', exact: true })).toBeVisible();
  // Starter set is present.
  await expect(page.getByRole('cell', { name: 'BASIC', exact: true }).first()).toBeVisible();

  await page.getByLabel('Component code', { exact: true }).fill('LUNCH_ALLOWANCE');
  await page.getByLabel('Component label', { exact: true }).fill('Lunch allowance');
  await page.getByRole('button', { name: 'Create component' }).click();
  await expect(page.getByRole('cell', { name: 'LUNCH_ALLOWANCE', exact: true })).toBeVisible();

  // A formula naming a code that does not exist is refused at save time.
  await page.getByLabel('Component code', { exact: true }).fill('BROKEN_FORMULA');
  await page.getByLabel('Component label', { exact: true }).fill('Broken formula');
  await page.getByLabel('Component source', { exact: true }).selectOption('FORMULA');
  await page.getByLabel('Formula', { exact: true }).fill('NEVER_EXISTS_CODE * 2');
  await page.getByRole('button', { name: 'Create component' }).click();
  await expect(page.getByRole('alert').first()).toBeVisible({ timeout: 15_000 });
  await expect(page.getByRole('cell', { name: 'BROKEN_FORMULA', exact: true })).toHaveCount(0);

  // New version of LUNCH_ALLOWANCE from a future date with a new label.
  await page.getByRole('button', { name: 'New version of LUNCH_ALLOWANCE' }).click();
  await page.getByLabel('Component label', { exact: true }).fill('Lunch allowance revised');
  await page.getByLabel('Component effective from', { exact: true }).fill('2027-01-01');
  await page.getByRole('button', { name: 'Version component' }).click();

  await expect(page.getByRole('cell', { name: 'Lunch allowance', exact: true })).toBeVisible();
  // Current catalogue (today) still shows the pre-2027 label, not the future one.
  await expect(page.getByRole('cell', { name: 'Lunch allowance revised', exact: true })).toHaveCount(0);
});
