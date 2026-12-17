import { test, expect } from '@playwright/test';
import { loadContext, login } from './helper';

test('payslip opens in new tab with employee code', async ({ page, context }) => {
  const ctx = loadContext();
  await login(page, ctx);

  const code = `SLIP-${Date.now()}`;
  await page.goto('/employees/new');
  await page.locator('select#locationId').waitFor({ timeout: 15_000 });
  await page.getByLabel('Employee code').fill(code);
  await page.getByLabel('Full name').fill('Payslip Employee');
  await page.getByLabel('Date of birth').fill('1990-01-01');
  await page.getByLabel('Date of joining').fill('2026-04-01');
  await page.getByLabel('Work location').selectOption({ index: 1 });
  await page.getByRole('button', { name: 'Create employee' }).first().click();
  await expect(page).toHaveURL(/\/employees\/.+/);

  await page.getByRole('button', { name: 'Salary' }).click();
  await expect(page).toHaveURL(/\/salary/);
  await page.getByLabel(/^CTC/).fill('240000');
  const monthlyInputs = page.getByLabel(/^Monthly amount/);
  await monthlyInputs.first().fill('10000');
  await monthlyInputs.nth(2).fill('10000');
  await page.getByRole('button', { name: 'Save salary version' }).first().click();
  await expect(page.getByText(/added|saved/i).first()).toBeVisible({ timeout: 15_000 });

  await page.goto('/payroll');
  await page.getByRole('button', { name: 'New run' }).first().click();
  await page.getByLabel('Period start').fill('2026-04-01');
  await page.getByLabel('Period end').fill('2026-04-30');
  await page.getByLabel('Financial year').fill('2026-27');
  await page.getByRole('button', { name: 'Create' }).click();
  await expect(page).toHaveURL(/\/payroll\/runs\/.+/);

  const [newPage] = await Promise.all([
    context.waitForEvent('page'),
    page.getByRole('button', { name: 'Payslip' }).first().click(),
  ]);
  await newPage.waitForLoadState('domcontentloaded');
  const html = await newPage.content();
  expect(html).toContain(code);
});
