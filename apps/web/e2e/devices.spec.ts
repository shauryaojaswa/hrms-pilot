import { test, expect } from '@playwright/test';
import { loadContext, login, createEmployee } from './helper';

/**
 * The attendance path a client uses before their device works: register the
 * device and send the punches it exported as a CSV. The file goes through the
 * same gateway as a live push, so the sheet is the same either way.
 */
test('register a device and import its punch file', async ({ page }) => {
  const ctx = loadContext('devices');
  await login(page, ctx);

  // The punches carry the employee's own code - the device does not know ours.
  const { code } = await createEmployee(page, 'DEV', 'Device Employee');

  await page.goto('/devices');
  await expect(page.getByRole('heading', { name: 'Devices', exact: true })).toBeVisible();

  // Register the device. The credential is shown once and never again.
  await page.getByLabel('Name').fill('E2E Gate Device');
  await page.getByLabel('Location').selectOption({ index: 1 });
  await page.getByRole('button', { name: 'Register device' }).click();
  // The HEADING, not the text. `getByText('The credential')` also matches the
  // register card's subtitle - "The credential is shown once" - so once a
  // credential actually exists the locator resolves to two elements and the
  // strict-mode check fails. That made the assertion ambiguous rather than
  // wrong: it could only ever pass while no credential was on the page.
  await expect(page.getByRole('heading', { name: 'The credential' })).toBeVisible({
    timeout: 30_000,
  });

  // The device's file: employee code, timestamp, punch type.
  const csv = [
    'employee_code,timestamp,punch_type',
    `${code},2026-11-02T09:02,IN`,
    `${code},2026-11-02T18:40,OUT`,
  ].join('\n');
  await page.setInputFiles('input[type="file"]', {
    name: 'device-export.csv',
    mimeType: 'text/csv',
    buffer: Buffer.from(csv, 'utf8'),
  });

  await page.getByLabel('Device').selectOption({ index: 1 });
  await page.getByRole('button', { name: 'Import punches' }).click();
  await expect(page.getByText(/Inserted 2/)).toBeVisible({ timeout: 30_000 });

  // And the device is in the registered list: only that list carries a Revoke.
  await expect(page.getByRole('button', { name: 'Revoke' })).toBeVisible();
});
