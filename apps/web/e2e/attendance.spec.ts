import { test, expect } from '@playwright/test';
import { loadContext, login } from './helper';

test('mark a day absent and persist', async ({ page }) => {
  const ctx = loadContext();
  await login(page, ctx);

  const code = `ATT-${Date.now()}`;
  await page.goto('/employees/new');
  await page.locator('select#locationId').waitFor({ timeout: 15_000 });
  await page.getByLabel('Employee code').fill(code);
  await page.getByLabel('Full name').fill('Attendance Employee');
  await page.getByLabel('Date of birth').fill('1990-01-01');
  await page.getByLabel('Date of joining').fill('2026-04-01');
  await page.getByLabel('Work location').selectOption({ index: 1 });
  await page.getByRole('button', { name: 'Create employee' }).first().click();
  // A client-side route change never fires a load event: assert the URL with the
  // retrying expectation instead of waitForURL (which would hang until timeout).
  await expect(page).toHaveURL(/\/employees\/.+/);
  const empId = page.url().split('/employees/')[1]!;

  await page.goto(`/attendance/${empId}?periodStart=2026-04-01&periodEnd=2026-04-30`);
  await page.locator('button[aria-label^="Edit"]').nth(4).click();
  await page.getByLabel('Status').selectOption('ABSENT');
  await page.getByRole('button', { name: 'Apply' }).click();
  await page.getByRole('button', { name: 'Save all' }).click();
  await expect(page.getByText(/Saved 1 day/)).toBeVisible({ timeout: 15_000 });

  // The change must survive a reload — that is the point of the journey.
  await page.reload();
  await expect(
    page.locator('button[aria-label^="Edit"]').nth(4),
  ).toHaveAttribute('aria-label', /Absent/i);
});
