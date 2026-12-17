import { test, expect } from '@playwright/test';
import { loadContext, login, createEmployee } from './helper';

test('mark a day absent and persist', async ({ page }) => {
  const ctx = loadContext('attendance');
  await login(page, ctx);

  const { id } = await createEmployee(page, 'ATT', 'Attendance Employee');

  await page.goto(`/attendance/${id}?periodStart=2026-04-01&periodEnd=2026-04-30`);
  await page.locator('button[aria-label^="Edit"]').nth(4).click();
  await page.getByLabel('Status').selectOption('ABSENT');
  await page.getByRole('button', { name: 'Apply' }).click();
  await page.getByRole('button', { name: 'Save all' }).click();
  await expect(page.getByText(/Saved 1 day/)).toBeVisible({ timeout: 15_000 });

  // The change must survive a reload - that is the point of the journey.
  await page.reload();
  await expect(page.locator('button[aria-label^="Edit"]').nth(4)).toHaveAttribute(
    'aria-label',
    /Absent/i,
  );
});
