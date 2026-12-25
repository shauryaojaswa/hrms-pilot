import { test, expect } from '@playwright/test';
import { loadContext, login } from './helper';

test('Pending approvals KPI counts COMPUTED and PENDING_APPROVAL runs consistently with Needs attention', async ({ page }) => {
  const ctx = loadContext('dashboard-pending-approvals');

  let items: Array<Record<string, unknown>> = [];
  const mkRun = (id: string, status: string) => ({
    runId: id,
    status,
    engineVersion: 'e2e-stub',
    runHash: '0'.repeat(64),
    financialYear: '2026-27',
    periodYear: 2026,
    periodMonth: 12,
    totalNetPaise: '100000',
    totalGrossPaise: '120000',
    totalDeductionsPaise: '20000',
    totalEmployerPaise: '0',
    employeeCount: 1,
    blockers: [],
    warnings: [],
    createdAt: '2026-12-25T10:00:00.000Z',
  });

  await page.route('**/v1/payroll/runs*', async (route) => {
    await route.fulfill({
      status: 200,
      headers: {
        'content-type': 'application/json',
        'access-control-allow-origin': '*',
      },
      body: JSON.stringify({ items, total: items.length, page: 1, pageSize: 50 }),
    });
  });

  // Case 1: one COMPUTED run awaiting review -> KPI must say 1, not "Nothing waiting".
  items = [mkRun('00000000-0000-4000-8000-000000000001', 'COMPUTED')];
  await login(page, ctx);

  const card = page.getByText(/^Pending approvals$/i).first().locator('..');
  await expect(card).toBeVisible({ timeout: 20_000 });
  await expect(card).toContainText('Runs waiting for a second person');
  await expect(card).not.toContainText('Nothing waiting');
  // Value sits in the KPI body row; assert standalone numeric line is 1.
  const text1 = await card.innerText();
  expect(text1.split('\n').map((s) => s.trim())).toContain('1');

  // Case 2: one COMPUTED + one PENDING_APPROVAL + one LOCKED -> KPI counts 2 (LOCKED excluded).
  items = [
    mkRun('00000000-0000-4000-8000-000000000001', 'COMPUTED'),
    mkRun('00000000-0000-4000-8000-000000000002', 'PENDING_APPROVAL'),
    mkRun('00000000-0000-4000-8000-000000000003', 'LOCKED'),
  ];
  await page.reload();
  await expect(card).toContainText('Runs waiting for a second person');
  const text2 = await card.innerText();
  expect(text2.split('\n').map((s) => s.trim())).toContain('2');

  // Case 3: only LOCKED -> nothing awaiting approval -> 0 and honest "Nothing waiting".
  items = [mkRun('00000000-0000-4000-8000-000000000003', 'LOCKED')];
  await page.reload();
  await expect(card).toContainText('Nothing waiting');
  const text3 = await card.innerText();
  expect(text3.split('\n').map((s) => s.trim())).toContain('0');
});
