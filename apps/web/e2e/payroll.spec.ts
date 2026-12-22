import { test, expect } from '@playwright/test';
import { loadContext, login, createEmployee, addSalaryVersion, seedAttendance, loginAs, waitForRun } from './helper';

test('run payroll, inspect, approve as second user', async ({ page }) => {
  const ctx = loadContext('payroll');
  await login(page, ctx);

  const { code, id } = await createEmployee(page, 'PAY', 'Payroll Employee');
  await addSalaryVersion(page);
  // The sheet must cover every day in service, or the engine refuses the run.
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
  const runId = page.url().split('/payroll/runs/')[1]!;

  // The run is computed on the worker, and the worker takes one job at a time
  // and alternates between tenants - so with another journey's run in the
  // queue, this one waits twice as long. Wait for the real condition instead
  // of assuming the run is ready when the URL changed.
  await waitForRun(page, ctx, runId);

  // Totals, then the line detail, then the trace behind a line.
  await expect(page.getByText(/Gross/i).first()).toBeVisible();
  // The employee's row in the RESULTS table. The code is also on the screen in
  // the blockers/warnings alert above the table, so the click is scoped to the
  // table - "click the code" alone would open nothing.
  const results = page.getByRole('table', { name: 'Payroll results' });
  await results.getByRole('cell', { name: code, exact: true }).first().click();
  await expect(page.getByRole('button', { name: 'Trace' }).first()).toBeVisible();
  await page.getByRole('button', { name: 'Trace' }).first().click();
  // The trace is a LABELLED definition list now - Rule, Formula, Rule-pack
  // version, Rounding, Inputs - so the journey asks for the rule label and for
  // the copy-trace control, not for the old "Rule: ..." string.
  await expect(page.getByText('Rule', { exact: true }).first()).toBeVisible();
  await expect(page.getByRole('button', { name: /Copy trace/i }).first()).toBeVisible();

  // Approve as a DIFFERENT user - maker-checker must allow a second person and
  // record who approved.
  await loginAs(page, ctx, '22222222-3333-4444-5555-666666666666');
  await page.goto(`/payroll/runs/${runId}`);
  await page.getByRole('button', { name: 'Approve' }).click();
  const dialog = page.getByRole('dialog');
  await expect(dialog).toBeVisible();

  // Every warning has to be acknowledged: the server refuses an approval that
  // does not carry the acknowledgement, and the audit log keeps it.
  const warnings = dialog.getByRole('checkbox');
  const warningCount = await warnings.count();
  expect(warningCount).toBeGreaterThan(0);
  for (let i = 0; i < warningCount; i++) {
    await warnings.nth(i).check();
  }

  const confirm = dialog.getByRole('button', { name: /Confirm|Approve/i });
  await expect(confirm).toBeVisible();
  await confirm.click();
  // The run's STATE, not the stepper: the stepper lists every step of the
  // lifecycle ("Approved" is one of them whether or not it has happened), so
  // the state has to be read from the badge in the header - which says
  // "Approved", not "APPROVED".
  const status = page.getByRole('group', { name: 'Run status' });
  await expect(status.getByText('Approved', { exact: true })).toBeVisible({ timeout: 15_000 });
});
