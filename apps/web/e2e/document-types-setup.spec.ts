import { expect, test } from '@playwright/test';
import { loadContext, login } from './helper';

/**
 * A COMPANY ADDS A TENTH DOCUMENT TYPE IN THE UI, PUTS IT ON THE CHECKLIST,
 * AND SEES IT IN THE MISSING-DOCUMENT REPORT.
 *
 * Brief O6's journey end to end through the real UI and API: add type ->
 * require it -> missing-document report counts it for the employee with
 * no document.
 */

test('adding a tenth document type in the UI and seeing it missing in the report', async ({ page }) => {
  const ctx = loadContext('document-types-setup');

  // One employee with no documents on file.
  await page.goto('/login');
  await login(page, ctx);
  await page.goto('/employees/new');
  await page.getByLabel('Employee code', { exact: true }).fill('DOC-TEN-1');
  await page.getByLabel('Full name', { exact: true }).fill('Checklist Person');
  await page.getByLabel('Date of joining', { exact: true }).fill('2026-01-10');
  await page.getByLabel('Work location').selectOption(ctx.locationId);
  await page.getByRole('button', { name: 'Save as draft' }).click();
  await expect(page).toHaveURL(/\/employees\/[0-9a-f-]{36}$/, { timeout: 30_000 });

  // Add the tenth type and require it.
  await page.goto('/setup/documents');
  await expect(page.getByRole('heading', { name: 'Document checklist', exact: true })).toBeVisible();
  await page.getByLabel('Document type code', { exact: true }).fill('POLICE_VERIFICATION');
  await page.getByLabel('Document type label', { exact: true }).fill('Police verification');
  await page.getByRole('button', { name: 'Add document type' }).click();
  await expect(page.getByRole('cell', { name: 'POLICE_VERIFICATION', exact: true })).toBeVisible();

  const requireToggle = page.getByRole('checkbox', { name: 'Require POLICE_VERIFICATION' });
  await expect(requireToggle).toBeEnabled();
  await requireToggle.click();
  await expect(page.getByRole('checkbox', { name: 'Require POLICE_VERIFICATION' })).toBeChecked();

  // The report shows it missing for that employee and drops once filtered.
  await page.goto('/reports/documents');
  await page.getByLabel('Document type', { exact: true }).selectOption('POLICE_VERIFICATION');
  await expect(page.getByText('DOC-TEN-1', { exact: true })).toBeVisible({ timeout: 15_000 });
  await expect(page.locator('tr', { hasText: 'DOC-TEN-1' }).getByText('Missing', { exact: true })).toBeVisible();
});
