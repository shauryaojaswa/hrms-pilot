import { test, expect } from '@playwright/test';
import { loadContext, login } from './helper';

test('run payroll, inspect, approve as second user', async ({ page }) => {
  const ctx = loadContext();
  await login(page, ctx);

  // create employee + salary
  const code = `PAY-${Date.now()}`;
  await page.goto('/employees/new');
  await page.locator('select#locationId').waitFor({ timeout: 15000 });
  await page.getByLabel('Employee code').fill(code);
  await page.getByLabel('Full name').fill('Payroll Employee');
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
  await expect(page.getByText(/Salary version added/i).or(page.getByText('Open'))).toBeVisible({ timeout: 15000 });

  // run payroll
  await page.goto('/payroll');
  await page.getByRole('button', { name: 'New run' }).click();
  await page.getByLabel('Period start').fill('2026-04-01');
  await page.getByLabel('Period end').fill('2026-04-30');
  await page.getByLabel('Financial year').fill('2026-27');
  await page.getByRole('button', { name: 'Create' }).click();
  await page.waitForURL(/\/payroll\/runs\/.+/);

  await expect(page.getByText(/Total|Gross/i)).toBeVisible();
  // expand employee lines
  await page.getByText(code).first().click();
  await expect(page.getByRole('button', { name: 'Trace' }).first()).toBeVisible();
  await page.getByRole('button', { name: 'Trace' }).first().click();
  await expect(page.getByText(/Rule:/)).toBeVisible();

  // payslip action presence checked in payslip spec; here approve as second user
  await page.evaluate(() => localStorage.clear());
  const secondUser = '22222222-3333-4444-5555-666666666666';
  await page.goto('/login');
  await page.getByLabel('Tenant UUID').fill(ctx.tenantId);
  await page.getByLabel('User UUID').fill(secondUser);
  await page.getByLabel('Roles (comma separated)').fill(ctx.roles);
  await page.getByRole('button', { name: 'Sign in' }).click();
  await page.waitForURL('/');
  // navigate back to run
  const runUrl = page.url(); // not run url; need store. We'll re-open from payroll list
  await page.goto('/payroll');
  await page.locator('tbody tr').first().click();
  await page.waitForURL(/\/payroll\/runs\/.+/);
  await page.getByRole('button', { name: 'Approve' }).click();
  await page.getByRole('button', { name: /Confirm|Approve/i }).click().catch(() => {});
  await expect(page.getByText('Approved').or(page.getByText('APPROVED'))).toBeVisible({ timeout: 15000 });
});



