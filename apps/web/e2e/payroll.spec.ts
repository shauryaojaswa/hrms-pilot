import { test, expect } from '@playwright/test';
import { loadContext, login } from './helper';

test('run payroll, inspect, approve as second user', async ({ page }) => {
  const ctx = loadContext();
  await login(page, ctx);

  // create employee + salary
  const code = `PAY-${Date.now()}`;
  await page.goto('/employees/new');
  await page.locator('select#locationId').waitFor({ timeout: 15_000 });
  await page.getByLabel('Employee code').fill(code);
  await page.getByLabel('Full name').fill('Payroll Employee');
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

  // run payroll
  await page.goto('/payroll');
  await page.getByRole('button', { name: 'New run' }).first().click();
  await page.getByLabel('Period start').fill('2026-04-01');
  await page.getByLabel('Period end').fill('2026-04-30');
  await page.getByLabel('Financial year').fill('2026-27');
  await page.getByRole('button', { name: 'Create' }).click();
  await expect(page).toHaveURL(/\/payroll\/runs\/.+/);

  // Totals, then the line detail, then the trace behind a line.
  await expect(page.getByText(/Gross/i).first()).toBeVisible();
  await page.getByText(code).first().click();
  await expect(page.getByRole('button', { name: 'Trace' }).first()).toBeVisible();
  await page.getByRole('button', { name: 'Trace' }).first().click();
  await expect(page.getByText(/Rule:/).first()).toBeVisible();

  // Approve as a DIFFERENT user — maker-checker must allow a second person and
  // record who approved.
  await page.evaluate(() => localStorage.clear());
  const secondUser = '22222222-3333-4444-5555-666666666666';
  await page.goto('/login');
  await page.getByLabel('Tenant UUID').fill(ctx.tenantId);
  await page.getByLabel('User UUID').fill(secondUser);
  await page.getByLabel('Roles (comma separated)').fill(ctx.roles);
  await page.getByRole('button', { name: 'Sign in' }).click();
  await expect(page).toHaveURL('/');

  await page.goto('/payroll');
  await page.locator('tbody tr').first().click();
  await expect(page).toHaveURL(/\/payroll\/runs\/.+/);
  await page.getByRole('button', { name: 'Approve' }).click();
  // The dialog's confirm button — asserted, never swallowed.
  const confirm = page.getByRole('dialog').getByRole('button', { name: /Confirm|Approve/i });
  await expect(confirm).toBeVisible();
  await confirm.click();
  await expect(page.getByText('Approved').or(page.getByText('APPROVED')).first()).toBeVisible({
    timeout: 15_000,
  });
});
