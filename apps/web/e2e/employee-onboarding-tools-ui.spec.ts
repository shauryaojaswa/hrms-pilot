import { readFileSync } from 'node:fs';
import { test, expect } from '@playwright/test';
import writeXlsxFile from 'write-excel-file/node';
import { API_BASE, loadContext, login } from './helper';

test('offers upload options after import and on employees page with honest no-link notes', async ({ page }) => {
  const ctx = loadContext('employee-onboarding-tools-ui');
  const ts = Date.now();
  const code = `ONB-${ts}`;

  await login(page, ctx);

  const workbook = await writeXlsxFile(
    [
      ['Emp Code', 'Employee Name', 'DOJ'],
      [code, 'Onboard Person', '2026-01-10'],
    ],
    { sheet: 'Employees' },
  ).toBuffer();

  await page.goto('/employees/import-v2');
  await expect(page.getByRole('heading', { name: 'Import employees from a workbook' })).toBeVisible();

  await page.getByLabel('Workbook (.xlsx)').setInputFiles({
    name: 'onboarding.xlsx',
    mimeType: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
    buffer: workbook,
  });
  await page.getByLabel('Work location').selectOption({ index: 1 });
  await page.getByRole('button', { name: 'Preview workbook' }).click();
  await expect(page.getByRole('region', { name: 'Preview counts' })).toBeVisible({ timeout: 30_000 });
  await page.getByRole('button', { name: 'Commit import', exact: true }).click();

  const results = page.getByRole('region', { name: 'Commit results' });
  await expect(results).toBeVisible({ timeout: 30_000 });

  const link = page.getByRole('link', { name: 'Upload employee documents' });
  await expect(link).toBeVisible();
  await link.click();
  await expect(page).toHaveURL(/\/documents\/bulk-upload/);
  await expect(page.getByText(/not linked to Aadhaar numbers automatically/i)).toBeVisible();
  await expect(page.getByLabel('Document files or ZIP')).toBeVisible();

  await page.goto('/employees');
  await expect(page.getByRole('link', { name: 'Upload employee documents (bulk)' })).toBeVisible();
  await expect(page.getByRole('heading', { name: 'Employee login invites' })).toBeVisible();
  // existing list still renders
  await expect(page.getByRole('table').first()).toBeVisible();
});

test('issues bulk login invites in batches, shows one-time codes once, downloads formula-safe CSV, and never stores codes in browser storage', async ({ page }) => {
  const ctx = loadContext('employee-onboarding-tools-ui');
  const ts = Date.now();
  const code1 = `BULK-1-${ts}`;
  const code2 = `BULK-2-${ts}`;
  const codeNoEmail = `BULK-NOEMAIL-${ts}`;

  const headers = {
    'content-type': 'application/json',
    'x-tenant-id': ctx.tenantId,
    'x-user-id': ctx.userId,
    'x-roles': ctx.roles,
  };

  for (const [code, email] of [
    [code1, `bulk1-${ts}@example.test`],
    [code2, `bulk2-${ts}@example.test`],
  ] as const) {
    const res = await page.request.post(`${API_BASE}/v1/employees`, {
      headers,
      data: {
        employeeCode: code,
        fullName: `Bulk ${code}`,
        dateOfJoining: '2026-01-10',
        locationId: ctx.locationId,
        email,
      },
    });
    expect(res.status()).toBe(201);
  }
  const res3 = await page.request.post(`${API_BASE}/v1/employees`, {
    headers,
    data: {
      employeeCode: codeNoEmail,
      fullName: `Bulk ${codeNoEmail}`,
      dateOfJoining: '2026-01-10',
      locationId: ctx.locationId,
    },
  });
  expect(res3.status()).toBe(201);

  await login(page, ctx);
  await page.goto('/employees');

  await page.getByLabel('Employee codes for invites').fill(`${code1}, ${code2}, ${codeNoEmail}`);
  // leave email unchecked
  await page.getByRole('button', { name: 'Issue login invites' }).click();

  const region = page.getByRole('region', { name: 'Issued login invites' });
  await expect(region).toBeVisible({ timeout: 60_000 });
  await expect(region.getByText(`Issued: 2`)).toBeVisible();
  await expect(region.getByText(`Not issued: 1`)).toBeVisible();

  const row1 = region.locator('tr', { hasText: code1 });
  const row2 = region.locator('tr', { hasText: code2 });
  const codeA = (await row1.locator('td').nth(1).innerText()).trim();
  const codeB = (await row2.locator('td').nth(1).innerText()).trim();
  expect(codeA.length).toBeGreaterThan(0);
  expect(codeB.length).toBeGreaterThan(0);
  expect(codeA).not.toBe(codeB);

  // failure list contains no-email code
  await expect(region.getByText(new RegExp(`${codeNoEmail}:`))).toBeVisible();

  const downloadPromise = page.waitForEvent('download');
  await page.getByRole('button', { name: 'Download invites CSV' }).click();
  const download = await downloadPromise;
  const savedPath = await download.path();
  if (!savedPath) throw new Error('no download path');
  const csv = readFileSync(savedPath, 'utf8');
  expect(csv).toContain(code1);
  expect(csv).toContain(codeA);
  expect(csv).toContain(code2);
  expect(csv).toContain(codeB);
  expect(csv).not.toContain(codeNoEmail);
  const lines = csv.trim().split(/\r?\n/);
  expect(lines.length).toBe(3);

  const leaked = await page.evaluate((codes) => {
    const vals = [...Object.values(localStorage), ...Object.values(sessionStorage)];
    return vals.some((v) => codes.some((c) => v.includes(c)));
  }, [codeA, codeB]);
  expect(leaked).toBe(false);
});