import { test, expect } from '@playwright/test';
import { loadContext, login, createEmployee, addSalaryVersion, seedAttendance } from './helper';

test('payslip opens in new tab with employee code', async ({ page, context }) => {
  const ctx = loadContext('payslip');
  await login(page, ctx);

  const { code, id } = await createEmployee(page, 'SLIP', 'Payslip Employee');
  await addSalaryVersion(page);
  await seedAttendance(page, ctx, id, '2026-04', 30);

  await page.goto('/payroll');
  await page.getByRole('button', { name: 'New run' }).first().click();
  // The wizard opens on "Before you run" - what the month still needs - and
  // the dates are the second step.
  await page.getByRole('button', { name: 'Continue' }).click();
  await page.getByLabel('Period start').fill('2026-04-01');
  await page.getByLabel('Period end').fill('2026-04-30');
  await page.getByLabel('Financial year').fill('2026-27');
  await page.getByRole('button', { name: 'Create' }).click();
  await expect(page).toHaveURL(/\/payroll\/runs\/.+/);

  const [newPage] = await Promise.all([
    context.waitForEvent('page'),
    page.getByRole('button', { name: 'Payslip', exact: true }).first().click(),
  ]);
  await newPage.waitForLoadState('domcontentloaded');
  const html = await newPage.content();
  expect(html).toContain(code);
});
