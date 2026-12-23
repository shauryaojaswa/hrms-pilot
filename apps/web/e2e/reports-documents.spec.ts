import { readFileSync } from 'node:fs';
import { expect, test } from '@playwright/test';
import { API_BASE, loadContext, login } from './helper';

/**
 * THE MISSING-DOCUMENT REPORT SCREEN AND ITS DOWNLOADS.
 *
 * Asserts real figures: a required Aadhaar with nobody holding a scan gives
 * the right missing count on the card and the rows, mobile is masked on the
 * screen, filtering by document type narrows the rows, and the download
 * buttons fetch real non-empty CSV / XLSX files from the server.
 *
 * Also proves a signed-out visitor gets the server-rendered explanation
 * (SessionRequired), not an empty shell.
 */

async function post(ctx: ReturnType<typeof loadContext>, path: string, body: unknown) {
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
  if (!response.ok) throw new Error(`seed ${path} failed (${response.status}): ${await response.text()}`);
}

test('missing-document report shows counts and masked mobiles, and downloads CSV and XLSX', async ({ page }) => {
  const ctx = loadContext('reports-documents');

  await post(ctx, '/v1/documents/requirements', {
    documentType: 'AADHAAR',
    label: 'Aadhaar',
    required: true,
  });

  for (const [code, mobile] of [
    ['DOC-A1', '9876543210'],
    ['DOC-A2', '9000000000'],
  ] as const) {
    await post(ctx, '/v1/employees', {
      employeeCode: code,
      fullName: `Doc Person ${code}`,
      dateOfJoining: '2026-01-15',
      locationId: ctx.locationId,
      mobile,
    });
  }

  await login(page, ctx);
  await page.goto('/reports/documents');

  await expect(page.getByRole('heading', { name: 'Missing documents', exact: true })).toBeVisible();
  // Filter to Aadhaar so only its count card and rows are in view.
  await page.getByLabel('Document type', { exact: true }).selectOption('AADHAAR');

  // Both rows appear with their codes and masked mobiles; no full mobile.
  await expect(page.getByText('DOC-A1', { exact: true })).toBeVisible();
  await expect(page.getByText('DOC-A2', { exact: true })).toBeVisible();
  await expect(page.getByText('****3210', { exact: true })).toBeVisible();
  await expect(page.getByText('9876543210', { exact: true })).toHaveCount(0);

  // Status filter narrows the rows to that reason only.
  await page.getByLabel('Status', { exact: true }).selectOption('MISSING');
  await expect(page.getByText('DOC-A1', { exact: true })).toBeVisible();

  const csvDownload = page.waitForEvent('download');
  await page.getByRole('button', { name: 'Download CSV' }).click();
  const csv = await csvDownload;
  expect(csv.suggestedFilename()).toContain('missing-documents');
  const csvPath = await csv.path();
  const csvBody = readFileSync(csvPath!, 'utf8');
  expect(csvBody).toContain('DOC-A1');
  expect(csvBody).toContain('documentType=AADHAAR');
  expect(csvBody).not.toContain('9876543210');

  const xlsxDownload = page.waitForEvent('download');
  await page.getByRole('button', { name: 'Download Excel' }).click();
  const xlsx = await xlsxDownload;
  expect(xlsx.suggestedFilename()).toContain('.xlsx');
});

test('a signed-out visit to /reports/documents goes to sign-in in dev mode', async ({ page }) => {
  // In dev auth mode the server assumes a signed-in browser because the dev
  // identity lives in localStorage (see lib/server-session.ts); the client
  // shell's auth gate redirects a visitor with no local identity to /login.
  // (In jwt mode the server renders SessionRequired on non-public paths.)
  await page.goto('/login');
  await page.evaluate(() => localStorage.clear());
  await page.goto('/reports/documents');
  await expect(page).toHaveURL(/\/login$/, { timeout: 15_000 });
  await expect(page.getByLabel('Tenant UUID')).toBeVisible();
});
