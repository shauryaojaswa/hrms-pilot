import { statSync } from 'node:fs';
import { expect, test } from '@playwright/test';
import { API_BASE, loadContext, login, type TestContext } from './helper';

/**
 * THE REPORTS HUB AND THE PEOPLE REPORTS.
 *
 * One employee is seeded through the API (date of joining 2026-02-10), then:
 *
 *   - the hub lists every report, and Employee master opens from it;
 *   - the seeded employee is in the employee master's results;
 *   - "Download Excel" produces a real, non-empty .xlsx file;
 *   - a saved view stores the Status filter, and after a reload selecting it
 *     restores that filter;
 *   - joiners and leavers, over an explicit period that covers the joining
 *     date, lists the employee as a JOINER.
 *
 * FILTERS APPLY AUTOMATICALLY on the report screens (no Apply button): every
 * filter change re-runs the report, so the spec only fills the fields and
 * waits for the row.
 */

async function post(ctx: TestContext, path: string, body: unknown): Promise<void> {
  const response = await fetch(`${API_BASE}${path}`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      'x-tenant-id': ctx.tenantId,
      'x-user-id': ctx.userId,
      'x-roles': 'hr.view,hr.write',
    },
    body: JSON.stringify(body),
  });
  if (!response.ok) {
    throw new Error(`seed ${path} failed (${response.status}): ${await response.text()}`);
  }
}

const EMPLOYEE_CODE = 'RPT-001';

test('reports hub, employee master with a saved view and Excel download, and joiners-leavers', async ({
  page,
}) => {
  const ctx = loadContext('reports');
  await post(ctx, '/v1/employees', {
    employeeCode: EMPLOYEE_CODE,
    fullName: 'Report Person',
    dateOfJoining: '2026-02-10',
    locationId: ctx.locationId,
  });

  await login(page, ctx);

  // ── the hub lists every report ─────────────────────────────────────
  await page.goto('/reports');
  await expect(page.getByRole('heading', { name: 'Reports', exact: true })).toBeVisible();
  for (const name of ['Employee master', 'Headcount', 'Joiners and leavers', 'Leave balances', 'Missing documents']) {
    // Scoped to <main>: the sidebar also carries a 'Missing documents' link.
    await expect(page.locator('main').getByRole('link', { name, exact: true })).toBeVisible();
  }

  // ── employee master: the seeded employee is in the results ────────
  await page.locator('main').getByRole('link', { name: 'Employee master', exact: true }).click();
  await expect(page).toHaveURL(/\/reports\/employee-master$/);
  await expect(page.getByRole('heading', { name: 'Employee master', exact: true })).toBeVisible();
  await expect(page.getByRole('cell', { name: EMPLOYEE_CODE })).toBeVisible();

  // ── the Excel download is a real non-empty workbook ───────────────
  const downloadPromise = page.waitForEvent('download');
  await page.getByRole('button', { name: 'Download Excel' }).click();
  const download = await downloadPromise;
  expect(download.suggestedFilename()).toMatch(/\.xlsx$/);
  const filePath = await download.path();
  if (!filePath) throw new Error('the downloaded workbook has no local path');
  expect(statSync(filePath).size).toBeGreaterThan(0);

  // ── a saved view keeps the filter state across a reload ────────────
  // A new employee is DRAFT, so this filter keeps the seeded row visible
  // while giving the saved view something non-default to remember.
  await page.getByLabel('Status', { exact: true }).selectOption('DRAFT');
  await expect(page.getByRole('cell', { name: EMPLOYEE_CODE })).toBeVisible();

  await page.getByLabel('Save current filters as').fill('My saved view');
  await page.getByRole('button', { name: 'Save view' }).click();
  await expect(
    page.getByLabel('Saved view').locator('option', { hasText: 'My saved view' }),
  ).toHaveCount(1);

  await page.reload();
  await expect(
    page.getByLabel('Saved view').locator('option', { hasText: 'My saved view' }),
  ).toHaveCount(1);
  await page.getByLabel('Saved view').selectOption({ label: 'My saved view' });
  await expect(page.getByLabel('Status', { exact: true })).toHaveValue('DRAFT');
  await expect(page.getByRole('cell', { name: EMPLOYEE_CODE })).toBeVisible();

  // ── joiners and leavers over a period covering the joining date ────
  // The period is set explicitly (not the month default) so the journey is
  // deterministic whatever month it runs in.
  await page.goto('/reports/joiners-leavers');
  await expect(page.getByRole('heading', { name: 'Joiners and leavers', exact: true })).toBeVisible();
  await page.getByLabel('From', { exact: true }).fill('2026-01-01');
  await page.getByLabel('To', { exact: true }).fill('2026-12-31');
  await expect(page.getByRole('cell', { name: EMPLOYEE_CODE })).toBeVisible();
  await expect(page.getByRole('cell', { name: 'JOINER' })).toBeVisible();
});
