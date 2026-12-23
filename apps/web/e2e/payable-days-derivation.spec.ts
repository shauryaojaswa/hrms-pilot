import { test, expect } from '@playwright/test';
import { API_BASE, loadContext, login, createEmployee, addSalaryVersion, seedAttendance } from './helper';

/**
 * Under FIXED_DIVISOR the run page shows basis payable days (`divisor − LOP`)
 * and the real calendar days separately. December 2026 has 31 days: 30 present
 * + 1 absent gives LOP 1, factor (30-1)/30, basis payable days 29 (30 − 1),
 * and real calendar days 31 with calendar payable days 30 (31 − 1). The old
 * display printed 30 in the payable-days column next to a 29/30 factor.
 */
test('run page shows divisor-basis payable days separately from calendar days in a 31-day month', async ({ page }) => {
  const ctx = loadContext('payable-days-derivation');
  await login(page, ctx);

  const { id } = await createEmployee(page, 'PDD', 'Derivation Employee');
  await addSalaryVersion(page);
  await seedAttendance(page, ctx, id, '2026-12', 31);

  // Override day 15 to ABSENT (1 LOP day of 31 calendar days).
  const attRes = await page.request.post(`${API_BASE}/v1/attendance/days`, {
    headers: {
      'content-type': 'application/json',
      'x-tenant-id': ctx.tenantId,
      'x-user-id': ctx.userId,
      'x-roles': 'hr.write,hr.view',
    },
    data: {
      days: [
        { employeeId: id, date: '2026-12-15', status: 'ABSENT', workedMinutes: 0, otMinutes: 0 },
      ],
    },
  });
  expect(attRes.status(), await attRes.text()).toBeLessThan(300);

  const runRes = await page.request.post(`${API_BASE}/v1/payroll/runs?sync=true`, {
    headers: {
      'content-type': 'application/json',
      'x-tenant-id': ctx.tenantId,
      'x-user-id': ctx.userId,
      'x-roles': ctx.roles,
    },
    data: {
      period: { periodStart: '2026-12-01', periodEnd: '2026-12-31', financialYear: '2026-27' },
      employeeIds: [id],
    },
  });
  expect(runRes.status(), await runRes.text()).toBe(201);
  const runBody = await runRes.json();
  const runId = runBody.runId ?? runBody.run?.id ?? runBody.run?.runId;
  expect(runId).toBeTruthy();

  await page.goto(`/payroll/runs/${runId}`);
  await expect(page.getByRole('heading').first()).toBeVisible();

  const mainRow = page.locator('tbody tr').filter({ hasText: id.slice(0, 8) }).first();
  const byCodeRow = page.locator('tbody tr', { hasText: 'PDD' }).first();
  const targetRow = (await byCodeRow.count()) > 0 ? byCodeRow : mainRow;
  await expect(targetRow).toBeVisible({ timeout: 30_000 });

  // Basis payable days = 30 (divisor) − 1 (LOP) = 29, NOT calendar 31 − 1 = 30.
  await expect(targetRow.locator('td').nth(5)).toHaveText('29', { timeout: 20_000 });

  // Expand the row to read the full derivation.
  await targetRow.click();
  const derivation = page.getByLabel(/^Payable days derivation/);
  await expect(derivation).toBeVisible();
  await expect(derivation).toContainText('Basis payable days (divisor − LOP): 29');
  await expect(derivation).toContainText('Real calendar days in period: 31');
  await expect(derivation).toContainText('calendar payable days (calendar − LOP): 30');
  await expect(derivation).toContainText('Present 30');
  await expect(derivation).toContainText('Absent 1');
});
