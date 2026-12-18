import { test, expect } from '@playwright/test';
import { loadContext, login, createEmployee, addSalaryVersion } from './helper';

test('salary version saves with rupees->paise conversion', async ({ page }) => {
  const ctx = loadContext('salary');
  await login(page, ctx);

  await createEmployee(page, 'SAL', 'Salary Employee');
  await addSalaryVersion(page);

  // The stored amount must be the paise value of the rupee amount entered:
  // ₹2,40,000 -> 24,000,000 paise, and the UI must render ₹2,40,000.
  // The locator is the versions table: the salary form also carries a live
  // summary that renders the same amount while typing, and an assertion that
  // can be satisfied by a preview proves nothing about what was stored.
  await page.reload();
  await page.waitForLoadState('networkidle');
  await expect(
    page.getByRole('table').first().getByText('2,40,000').first(),
  ).toBeVisible({ timeout: 30_000 });
});
