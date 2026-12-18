import { test, expect } from '@playwright/test';
import { loadContext, login, createEmployee, addSalaryVersion, seedAttendance } from './helper';
import { API_BASE } from './helper';

/**
 * The parallel run, through the screen a payroll manager uses.
 *
 * This is the workflow the whole pilot is judged on: take the incumbent's own
 * file, compare it with what we computed, and see every difference with the
 * amounts on both sides. The journey deliberately puts ONE wrong amount in
 * the file, so the difference it finds is a difference we made - and then it
 * classifies it, because an unexplained difference is not a finished
 * reconciliation.
 */
test('import the incumbent file, see the difference, classify it', async ({ page }) => {
  const ctx = loadContext('reconciliation');
  await login(page, ctx);

  const { code, id } = await createEmployee(page, 'REC', 'Reconciliation Employee');
  await addSalaryVersion(page);
  await seedAttendance(page, ctx, id, '2026-04', 30);

  // The run the comparison is against.
  await page.goto('/payroll');
  await page.getByRole('button', { name: 'New run' }).first().click();
  await page.getByLabel('Period start').fill('2026-04-01');
  await page.getByLabel('Period end').fill('2026-04-30');
  await page.getByLabel('Financial year').fill('2026-27');
  await page.getByRole('button', { name: 'Create' }).click();
  await expect(page).toHaveURL(/\/payroll\/runs\/.+/);
  const runId = page.url().split('/payroll/runs/')[1]!;

  // What we computed, so the file can be built from it.
  const detail = await (
    await page.request.get(`${API_BASE}/v1/payroll/runs/${runId}`, {
      headers: {
        'x-tenant-id': ctx.tenantId,
        'x-user-id': ctx.userId,
        'x-roles': ctx.roles,
      },
    })
  ).json();
  const statement = (detail.statements ?? detail.results ?? []).find(
    (s: any) => s.employeeCode === code || s.employeeId === id,
  );
  expect(statement, 'the run must have produced a statement for the employee').toBeTruthy();

  // The incumbent's file: our figures, with ONE component wrong by a rupee.
  const components = (statement.lines ?? [])
    .filter((l: any) => l.kind !== 'INFORMATIONAL')
    .map((l: any) => l.componentCode as string);
  expect(components.length).toBeGreaterThan(0);
  const wrongCode = components[0]!;
  const wrongAmount = Number(statement.lines.find((l: any) => l.componentCode === wrongCode)!.amountPaise) - 100;
  const header = ['employee_code', 'gross_paisa', 'net_paisa', wrongCode];
  const csv = [
    header.join(','),
    [
      code,
      String(statement.grossPaise),
      String(statement.netPaise),
      String(wrongAmount),
    ].join(','),
  ].join('\n');

  await page.goto('/reconciliation');
  await expect(page.getByRole('heading', { name: 'Reconciliation' })).toBeVisible();

  await page.getByLabel('Run ID', { exact: true }).fill(runId);
  await page.getByLabel('File name', { exact: true }).fill('incumbent-e2e.csv');
  await page.getByLabel('Incumbent CSV').fill(csv);
  await page.getByRole('button', { name: 'Import' }).click();

  // Compare is only enabled once there is an import.
  const compare = page.getByRole('button', { name: 'Compare' });
  await expect(compare).toBeEnabled({ timeout: 20_000 });
  await compare.click();

  // The difference is on the screen, with both amounts.
  await expect(page.getByText(code, { exact: true }).first()).toBeVisible({ timeout: 20_000 });
  await expect(page.getByText(wrongCode).first()).toBeVisible({ timeout: 20_000 });

  // And it can be classified: an unexplained difference is not a finished
  // reconciliation.
  await page.getByRole('button', { name: 'Classify' }).first().click();
  const dialog = page.getByRole('dialog');
  await expect(dialog).toBeVisible();
  await dialog.getByLabel(/classification/i).selectOption('RULE');
  await dialog.getByLabel(/note/i).fill('The incumbent withheld this on a day the sheet says the employee worked.');
  await dialog.getByRole('button', { name: /save|classify/i }).last().click();
  await expect(dialog).toBeHidden({ timeout: 15_000 });

  await expect(page.getByText('RULE').first()).toBeVisible({ timeout: 20_000 });
});
