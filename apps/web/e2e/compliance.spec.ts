import { test, expect } from '@playwright/test';
import {
  loadContext,
  login,
  createEmployee,
  addSalaryVersion,
  seedAttendance,
  currentPeriod,
  waitForRun,
} from './helper';

/**
 * The compliance calendar is an operational workflow, not a list.
 *
 * The brief is explicit: calculated exports must become "an operational
 * compliance workflow rather than download buttons". So the journey runs the
 * month, opens the calendar, and RECORDS a filing - and then checks that the
 * calendar now says what was filed and what is still outstanding.
 *
 * The period is read from the product itself (the shell's period selector),
 * not hard-coded: every screen follows that period, and a journey that
 * hard-codes a month breaks the moment the calendar moves.
 */
test('the calendar lists what is due and records what was filed', async ({ page }) => {
  const ctx = loadContext('compliance');
  await login(page, ctx);

  const period = await currentPeriod(page);
  const daysInMonth = Number(period.end.slice(-2));

  // Somebody on the payroll for this month: joined on the first, so the
  // sheet has to cover the whole month.
  const { code, id } = await createEmployee(page, 'CMP', 'Compliance Employee', period.start);
  await addSalaryVersion(page, period.start);
  await seedAttendance(page, ctx, id, period.period, daysInMonth);

  await page.goto('/payroll');
  await page.getByRole('button', { name: 'New run' }).first().click();
  // The wizard opens on "Before you run" - what the month still needs - and
  // the dates are the second step.
  await page.getByRole('button', { name: 'Continue' }).click();
  await page.getByLabel('Period start').fill(period.start);
  await page.getByLabel('Period end').fill(period.end);
  await page.getByLabel('Financial year').fill(period.financialYear);
  await page.getByRole('button', { name: 'Create' }).click();
  await expect(page).toHaveURL(/\/payroll\/runs\/.+/);
  const runId = page.url().split('/payroll/runs/')[1]!;
  // The calendar is derived from the run, so it is empty until the worker has
  // computed it.
  await waitForRun(page, ctx, runId);

  await page.goto('/compliance');
  await expect(page.getByRole('heading', { name: 'Compliance calendar' })).toBeVisible();

  // The calendar now carries the month's obligations. PF is the one that is
  // always due for an employee above the ceiling-free threshold.
  await expect(page.getByText('PF_ECR').first()).toBeVisible({ timeout: 30_000 });
  // And it is not empty: a row that exists but says nothing is not a record.
  const pfRow = page.locator('tr', { has: page.getByText('PF_ECR', { exact: true }) }).first();
  const due = await pfRow.locator('td').nth(3).textContent();
  expect(due?.replace(/[^0-9]/g, '')).not.toBe('');

  // Record a filing: the workflow, not a download.
  await page.getByRole('button', { name: 'Record filing' }).first().click();
  const dialog = page.getByRole('dialog');
  await expect(dialog).toBeVisible();
  await dialog.getByLabel('Reference', { exact: true }).fill('E2E-CHALLAN-1');
  await dialog.getByRole('button', { name: 'Save' }).click();
  await expect(dialog).toBeHidden({ timeout: 15_000 });

  // The filing is on the record: the status becomes FILED when the amount
  // filed equals the amount due. `exact` matters - the other status is
  // FILED_WITH_DIFFERENCE, and a substring match would pass for the wrong
  // reason. The badge now humanises the enum ("Filed"), so the assertion
  // follows the copy while keeping the exact match that distinguishes it from
  // "Filed with difference".
  await expect(page.getByText('Filed', { exact: true }).first()).toBeVisible({ timeout: 20_000 });

  // And the employee the journey made is still on the payroll.
  await page.goto(`/employees/${id}`);
  await expect(page.getByText(code).first()).toBeVisible({ timeout: 20_000 });
});
