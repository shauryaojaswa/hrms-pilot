import { test, expect } from '@playwright/test';
import { loadContext, login } from './helper';

/**
 * The onboarding journey: a CSV of employees arrives through the browser.
 *
 * This is how 200 employees reach the payroll - the client hands over a file
 * and nobody types an employee in by hand.
 */
test('import employees from a CSV', async ({ page }) => {
  const ctx = loadContext('employees');
  await login(page, ctx);

  await page.goto('/employees/import');
  await expect(page.getByRole('heading', { name: 'Import employees' })).toBeVisible();

  const code = `IMP-${Date.now()}`;
  const csv = [
    'employee_code,name,date_of_joining,date_of_birth,gender,state_code,ctc',
    `${code},Imported Employee,2026-04-01,1990-01-01,MALE,MH,240000`,
  ].join('\n');

  await page.setInputFiles('input[type="file"]', {
    name: 'employees.csv',
    mimeType: 'text/csv',
    buffer: Buffer.from(csv, 'utf8'),
  });

  await page.getByRole('button', { name: 'Import file' }).click();

  // The outcome, not the toast: the counts are what the operator needs.
  await expect(page.getByText('Employees', { exact: true })).toBeVisible({ timeout: 30_000 });
  await expect(page.getByText('Salary versions', { exact: true })).toBeVisible();

  // And the employee is really there: the list knows it. The list renders the
  // code twice - once in the stacked cards a phone sees, once in the table -
  // so the journey asks for the one a person can actually see.
  await page.goto('/employees');
  await expect(page.getByText(code, { exact: true }).filter({ visible: true }).first()).toBeVisible({
    timeout: 20_000,
  });
});
