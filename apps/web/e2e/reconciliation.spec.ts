import { test, expect } from '@playwright/test';
import { loadContext, login, createEmployee, addSalaryVersion, seedAttendance, waitForRun, fillAndCheck } from './helper';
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
  // The wizard opens on "Before you run" - what the month still needs - and
  // the dates are the second step.
  await page.getByRole('button', { name: 'Continue' }).click();
  await page.getByLabel('Period start').fill('2026-04-01');
  await page.getByLabel('Period end').fill('2026-04-30');
  await page.getByLabel('Financial year').fill('2026-27');
  await page.getByRole('button', { name: 'Create' }).click();
  await expect(page).toHaveURL(/\/payroll\/runs\/.+/);
  const runId = page.url().split('/payroll/runs/')[1]!;

  // What we computed, so the file can be built from it. The run is computed
  // on the worker, so this waits for the real condition instead of assuming
  // the URL change meant the run existed.
  const detail = await waitForRun(page, ctx, runId);
  // `results` is the shaped array (employeeId, employeeCode, lines with
  // amountPaise). `statements` is the RAW database rows, snake_case and with
  // no employee code - preferring it makes the match fail for a reason that
  // has nothing to do with the product.
  const statement = (detail.results ?? []).find(
    (s: any) => s.employeeCode === code || s.employeeId === id,
  );
  expect(statement, 'the run must have produced a statement for the employee').toBeTruthy();

  // The incumbent's file: our figures, with ONE component wrong by a rupee.
  //
  // The line shape here is the ENGINE's ({ code, kind, name, amountPaise }),
  // not the database's (component_code, amount_paisa): the run detail returns
  // the stored engine result. Reading componentCode produced an empty column
  // in the file header and the comparison found nothing at all.
  const components = (statement.lines ?? [])
    .filter((l: any) => l.kind !== 'INFORMATIONAL')
    .map((l: any) => l.code as string);
  expect(components.length).toBeGreaterThan(0);
  const wrongCode = components[0]!;
  const wrongAmount =
    Number(statement.lines.find((l: any) => l.code === wrongCode)!.amountPaise) - 100;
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

  // The run is CHOSEN, not pasted: the screen offers the month's runs by name
  // and status, because a raw UUID is a support tool, not a payroll
  // manager's idea of "which run".
  await page.getByLabel('Payroll run', { exact: true }).selectOption(runId);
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
  // reconciliation. The form is inline, and Save stays disabled until both
  // the classification and the note are there - the note is mandatory.
  await page.getByRole('button', { name: 'Classify' }).first().click();
  const save = page.getByRole('button', { name: 'Save' });
  await expect(save).toBeDisabled();
  await page.getByLabel('Classification').selectOption('RULE');
  await expect(save).toBeDisabled();
  await fillAndCheck(
    page,
    page.getByLabel('Note'),
    'The incumbent withheld this on a day the sheet says the employee worked.',
    'Note',
  );
  await expect(save).toBeEnabled();
  await save.click();

  await expect(page.getByText('RULE').first()).toBeVisible({ timeout: 20_000 });
});
