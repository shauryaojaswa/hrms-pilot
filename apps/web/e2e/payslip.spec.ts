import { test, expect } from '@playwright/test';
import { loadContext, login } from './helper';

test('payslip opens in new tab with employee code', async ({ page, context }) => {
  const ctx = loadContext();
  await login(page, ctx);

  const code = `SLIP-${Date.now()}`;
  await page.goto('/employees/new');
  await page.locator('select#locationId').waitFor({ timeout: 15000 });
  await page.getByLabel('Employee code').fill(code);
  await page.getByLabel('Full name').fill('Payslip Employee');
  await page.getByLabel('Date of birth').fill('1990-01-01');
  await page.getByLabel('Date of joining').fill('2026-04-01');
  await page.getByLabel('Work location').selectOption({ index: 1 });
  await page.getByRole('button', { name: 'Create employee' }).click();
  await page.waitForURL(/\/employees\/.+/);
  await page.getByRole('button', { name: 'Salary' }).click();
  await page.getByLabel('CTC (₹1)').fill('240000');
  await page.getByLabel('Monthly amount (₹1)').first().fill('10000');
  await page.getByLabel('Monthly amount (₹1)').nth(2).fill('10000');
  await page.getByRole('button', { name: 'Save salary version' }).click();
  await page.waitForTimeout(1000);

  await page.goto('/payroll');
  await page.getByRole('button', { name: 'New run' }).click();
  await page.getByLabel('Period start').fill('2026-04-01');
  await page.getByLabel('Period end').fill('2026-04-30');
  await page.getByLabel('Financial year').fill('2026-27');
  await page.getByRole('button', { name: 'Create' }).click();
  await page.waitForURL(/\/payroll\/runs\/.+/);

  const [newPage] = await Promise.all([
    context.waitForEvent('page'),
    page.getByRole('button', { name: 'Payslip' }).first().click(),
  ]);
  await newPage.waitForLoadState('domcontentloaded');
  const html = await newPage.content();
  expect(html).toContain(code);
});



