import { test, expect } from '@playwright/test';
import writeXlsxFile from 'write-excel-file/node';
import { API_BASE, loadContext, login, createEmployee } from './helper';

/**
 * HR admin imports fixed salary amounts from an Excel register through the UI:
 * preview writes nothing, commit creates salary versions, re-commit is
 * alreadyCommitted, and re-preview of the same file is all UNCHANGED.
 */
test('salary import wizard previews, commits once and re-imports without new versions', async ({ page }) => {
  const ctx = loadContext('salary-import-ui');
  await login(page, ctx);

  const { code } = await createEmployee(page, 'SUI', 'Salary Import Person');

  const rows = [
    ['Emp Code', 'Basic + DA', 'HRA'],
    [code, 15000, 6000],
  ];
  const buffer = await writeXlsxFile(
    rows.map((r) =>
      r.map((v) => (typeof v === 'number' ? { type: Number, value: v } : { type: String, value: String(v) })),
    ),
  ).toBuffer();

  await page.goto('/employees/import-salary');
  await expect(page.getByRole('heading', { name: 'Import salaries from Excel', exact: true })).toBeVisible();

  // Effective date required — refusing without it (never silently using today).
  await page.getByLabel('Salary register file (.xlsx)', { exact: true }).setInputFiles({
    name: 'salary-register.xlsx',
    mimeType: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
    buffer: Buffer.from(buffer),
  });
  await page.getByRole('button', { name: 'Preview salary import', exact: true }).click();
  await expect(page.getByRole('alert').filter({ hasText: 'Effective from date is required' })).toBeVisible();

  await page.getByLabel('Effective from', { exact: true }).fill('2026-11-01');
  await page.getByRole('button', { name: 'Preview salary import', exact: true }).click();

  await expect(page.getByLabel('Preview counts')).toContainText('New versions: 1');
  await expect(page.getByRole('cell', { name: code, exact: true })).toBeVisible();
  await expect(page.getByText(/BASIC: 15,000\.00/).first()).toBeVisible();

  // Count salary versions directly via API: 1 after first commit, still 1 after re-commit.
  const versionCount = async (): Promise<number> => {
    const listRes = await page.request.get(`${API_BASE}/v1/employees?search=${code}&pageSize=5`, {
      headers: {
        'x-tenant-id': ctx.tenantId,
        'x-user-id': ctx.userId,
        'x-roles': ctx.roles,
      },
    });
    const list = await listRes.json();
    const empId = (list.items as Array<{ id: string }>)[0]!.id;
    const salRes = await page.request.get(`${API_BASE}/v1/employees/${empId}/salary-versions`, {
      headers: {
        'x-tenant-id': ctx.tenantId,
        'x-user-id': ctx.userId,
        'x-roles': ctx.roles,
      },
    });
    const sal = await salRes.json();
    const items = Array.isArray(sal) ? sal : (sal.items ?? sal.versions ?? []);
    return items.length;
  };

  await page.getByRole('button', { name: 'Commit salary import', exact: true }).click();
  await expect(page.getByRole('status').filter({ hasText: 'Committed:' })).toBeVisible();
  expect(await versionCount()).toBe(1);

  // A committed preview disables its commit button (no accidental double-click).
  await expect(page.getByRole('button', { name: 'Commit salary import', exact: true })).toBeDisabled();

  // Brief acceptance: re-importing the SAME file after commit creates no second salary version.
  await page.getByRole('button', { name: 'Preview salary import', exact: true }).click();
  await expect(page.getByLabel('Preview counts')).toContainText('Already unchanged: 1');
  await expect(page.getByLabel('Preview counts')).toContainText('New versions: 0');
  await page.getByRole('button', { name: 'Commit salary import', exact: true }).click();
  await expect(page.getByRole('status').filter({ hasText: '0 created' })).toBeVisible();
  expect(await versionCount()).toBe(1);
});
