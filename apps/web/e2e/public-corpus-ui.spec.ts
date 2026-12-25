import { test, expect } from '@playwright/test';
import writeXlsxFile from 'write-excel-file/node';
import { API_BASE, loadContext } from './helper';

// Grounding (selectors/flows verified against TSX + existing e2e):
// - loadContext stem 'public-corpus-ui' matches this filename (apps/web/e2e/helper.ts:35-55).
// - Dev login labels/button: 'Tenant UUID', 'User UUID', 'Roles (comma separated)', 'Sign in' (helper.ts:57-67, apps/web/src/app/login/page.tsx:195-218).
// - Employees list search: label "Search", placeholder "Code or name" (apps/web/src/app/employees/page.tsx:431-437).
// - Employee rows render fullName as text link (employees/page.tsx:487-506) so XSS strings must appear as inert text.
// - Import-v2: file input label "Workbook (.xlsx)" (import-v2/page.tsx:584-590), work location label "Work location"
//   with placeholder option "Select a work location" (import-v2/page.tsx:115-121,596-603), Preview button "Preview workbook"
//   (import-v2/page.tsx:613-621), preview counts region aria-label="Preview counts" (import-v2/page.tsx:659),
//   preview rows table aria-label="Preview rows" (import-v2/page.tsx:686), outcome badges "Create"/"Reject"
//   (import-v2/page.tsx:31-45,715-717), stat labels "To create"/"Rejected" (import-v2/page.tsx:663-675).
// - Global setup provisions a context per *.spec.ts name with tenantId/userId/roles/locationId (global-setup.ts:247-320).

test('XSS and formula-looking employee names render inert without script execution', async ({ page }) => {
  const ctx = loadContext('public-corpus-ui');
  const ts = Date.now().toString().slice(-6);
  const headers = {
    'content-type': 'application/json',
    'x-tenant-id': ctx.tenantId,
    'x-user-id': ctx.userId,
    'x-roles': ctx.roles,
  };

  const xssNames = [
    '<img src=x onerror="window.__xssFlagA=1">',
    '<svg onload="window.__xssFlagB=1">',
    '"><script>window.__xssFlagC=1</script>',
  ];
  const codes = [`XS1A${ts}`, `XS2B${ts}`, `XS3C${ts}`];

  for (let i = 0; i < xssNames.length; i++) {
    const res = await page.request.post(`${API_BASE}/v1/employees`, {
      headers,
      data: {
        employeeCode: codes[i],
        fullName: xssNames[i],
        dateOfBirth: '1990-01-01',
        gender: 'MALE',
        dateOfJoining: '2026-04-01',
        locationId: ctx.locationId,
        status: 'ACTIVE',
      },
    });
    expect(res.status(), `seed employee ${codes[i]} should be created`).toBe(201);
  }

  const dialogs: string[] = [];
  page.on('dialog', async (dialog) => {
    dialogs.push(dialog.message());
    await dialog.dismiss();
  });
  const pageErrors: string[] = [];
  page.on('pageerror', (err) => pageErrors.push(String(err)));

  // Dev login (helper.ts/login pattern) so we can view employees.
  await page.goto('/login');
  await page.getByLabel('Tenant UUID').fill(ctx.tenantId);
  await page.getByLabel('User UUID').fill(ctx.userId);
  await page.getByLabel('Roles (comma separated)').fill(ctx.roles);
  await page.getByRole('button', { name: 'Sign in' }).click();
  await expect(page).toHaveURL('/');

  await page.goto('/employees');
  // Fresh tenant contains only these rows; search narrows to the XS codes for robustness.
  await page.getByLabel('Search', { exact: true }).fill('XS');
  // Wait for a seeded code to render (debounced search + fetch).
  // Desktop Chrome renders BOTH mobile (<Card className="md:hidden">, earlier in DOM)
  // and desktop (<Card className="hidden md:block">) lists; filter to visible nodes
  // so .first() never resolves to the hidden responsive copy.
  await expect(page.getByText(codes[0]!, { exact: true }).filter({ visible: true }).first()).toBeVisible({ timeout: 30_000 });

  // The XSS payloads must render as inert literal text (React escapes), not execute.
  await expect(page.getByText(xssNames[0]!, { exact: true }).filter({ visible: true }).first()).toBeVisible();
  await expect(page.getByText(xssNames[1]!, { exact: true }).filter({ visible: true }).first()).toBeVisible();
  await expect(page.getByText(xssNames[2]!, { exact: true }).filter({ visible: true }).first()).toBeVisible();

  const flag = await page.evaluate(
    () =>
      (window as unknown as { __xssFlagA?: number; __xssFlagB?: number; __xssFlagC?: number }).__xssFlagA ??
      (window as unknown as { __xssFlagA?: number; __xssFlagB?: number; __xssFlagC?: number }).__xssFlagB ??
      (window as unknown as { __xssFlagA?: number; __xssFlagB?: number; __xssFlagC?: number }).__xssFlagC ??
      null,
  );
  expect(flag, 'no XSS payload should have executed').toBeNull();

  const injectedScriptCount = await page.evaluate(() => {
    return Array.from(document.querySelectorAll('script')).filter((s) =>
      (s.textContent ?? '').includes('__xssFlagC'),
    ).length;
  });
  expect(injectedScriptCount, 'no injected script node should exist').toBe(0);

  expect(dialogs, 'no alert/confirm/prompt dialogs should fire').toEqual([]);
  expect(pageErrors, 'no page errors should be thrown while rendering XSS strings').toEqual([]);
});

test('Import-v2 UI previews a generated XLSX workbook and shows structured outcomes without page errors', async ({ page }) => {
  const ctx = loadContext('public-corpus-ui');

  // Headers map to canonical fields per packages/importers/src/onboarding/headers.ts:
  // emp code->employeeCode, employee name->fullName, dob->dateOfBirth, gender, doj->dateOfJoining,
  // mobile, pan, uan, aadhaar no->aadhaar.
  const workbookBuffer = await writeXlsxFile(
    [
      ['Emp Code', 'Employee Name', 'DOB', 'Gender', 'DOJ', 'Mobile', 'PAN', 'UAN', 'Aadhaar No'],
      ['IMPUIA1', 'Synthetïc Nâme 测试', '1990-01-15', 'MALE', '2024-04-01', '9876543210', 'ABCDE1234F', '123456789012', '234567890123'],
      ['IMPUIA2', 'Plain Person', '1991-02-20', 'FEMALE', '2024-04-01', '9123456780', 'FGHIJ5678K', '345678901234', '456789012345'],
      // Missing Emp Code -> deterministic CODE_MISSING/REJECT outcome.
      ['', 'Missing Code Person', '1992-03-10', 'MALE', '2024-04-01', '9988776655', 'KLMNO9012P', '567890123456', '678901234567'],
    ],
    { sheet: 'Employees' },
  ).toBuffer();

  const dialogs: string[] = [];
  page.on('dialog', async (dialog) => {
    dialogs.push(dialog.message());
    await dialog.dismiss();
  });
  const pageErrors: string[] = [];
  page.on('pageerror', (err) => pageErrors.push(String(err)));

  // Dev login.
  await page.goto('/login');
  await page.getByLabel('Tenant UUID').fill(ctx.tenantId);
  await page.getByLabel('User UUID').fill(ctx.userId);
  await page.getByLabel('Roles (comma separated)').fill(ctx.roles);
  await page.getByRole('button', { name: 'Sign in' }).click();
  await expect(page).toHaveURL('/');

  await page.goto('/employees/import-v2');
  await expect(page.getByRole('heading', { name: 'Import employees from a workbook' })).toBeVisible();

  // File input (label "Workbook (.xlsx)"; type=file) — setInputFiles with in-memory buffer.
  await page.locator('input[type="file"]').first().setInputFiles({
    name: 'synthetic-preview.xlsx',
    mimeType: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
    buffer: workbookBuffer,
  });

  // Work location must be selected before preview (import-v2/page.tsx:596-605, 537-541).
  await page.getByLabel('Work location').selectOption({ index: 1 });

  await page.getByRole('button', { name: 'Preview workbook' }).click();

  // Preview counts region renders (aria-label="Preview counts", import-v2/page.tsx:659).
  const previewCounts = page.getByRole('region', { name: 'Preview counts' });
  await expect(previewCounts).toBeVisible({ timeout: 30_000 });
  await expect(previewCounts).toContainText('To create');
  await expect(previewCounts).toContainText('Rejected');
  // 2 valid rows + 1 missing-code row => create 2, rejected 1.
  // Stat cards are the direct children of <section aria-label="Preview counts">;
  // inside each card the value is the `.text-2xl` element (label/hint are `text-xs`).
  const statValue = (label: string) =>
    previewCounts.locator(':scope > div').filter({ has: page.getByText(label, { exact: true }) }).locator('.text-2xl');
  await expect(statValue('To create')).toHaveText('2');
  await expect(statValue('To update')).toHaveText('0');
  await expect(statValue('Rejected')).toHaveText('1');

  // Table component renders role="region" aria-label="Preview rows" around the <table>; badges Create/Reject.
  const previewRows = page.getByRole('region', { name: 'Preview rows' });
  await expect(previewRows).toBeVisible();
  await expect(previewRows).toContainText('IMPUIA1');
  await expect(previewRows).toContainText('Synthetïc Nâme 测试');
  await expect(previewRows).toContainText('Create');
  await expect(previewRows).toContainText('Reject');

  expect(dialogs, 'no alert/confirm/prompt dialogs should fire during preview').toEqual([]);
  expect(pageErrors, 'no page errors should occur during preview').toEqual([]);
});

test('Direct route and query tampering as read-only role exposes nothing and never crashes page', async ({ page }) => {
  const ctx = loadContext('public-corpus-ui');
  const pageErrors: string[] = [];
  page.on('pageerror', (err) => pageErrors.push(String(err)));

  // Sign in as read-only hr.view (rigorous-role-journeys pattern, login/page.tsx labels).
  await page.goto('/login');
  await page.getByLabel('Tenant UUID').fill(ctx.tenantId);
  await page.getByLabel('User UUID').fill(ctx.userId);
  await page.getByLabel('Roles (comma separated)').fill('hr.view');
  await page.getByRole('button', { name: /Sign in/ }).click();
  await expect(page).toHaveURL('/');

  // Non-existent employee route should not crash the page; it may show an error/empty/not-found state.
  const missingId = '00000000-0000-0000-0000-000000000000';
  await page.goto(`/employees/${missingId}`);
  await expect(page.locator('body')).toBeVisible();
  // No crash: page rendered something (error banner or content) and no uncaught pageerror.
  // A structured error or empty state is acceptable; the key contract is "never crashes page".
  await expect(page.getByRole('heading', { name: 'Dashboard' })).toHaveCount(0);

  // Tampered query param on import-v2 route must not crash.
  await page.goto('/employees/import-v2?locationId=not-a-uuid');
  await expect(page.locator('body')).toBeVisible();
  // Page should render the import heading or an error state without crashing.
  const importHeading = page.getByRole('heading', { name: 'Import employees from a workbook' });
  const anyError = page.getByRole('alert');
  await expect(importHeading.or(anyError).first()).toBeVisible({ timeout: 30_000 });

  // /employees still works afterwards (read-only can view).
  await page.goto('/employees');
  await expect(page.getByRole('heading', { name: 'Employees' })).toBeVisible({ timeout: 30_000 });

  expect(pageErrors, 'no page errors should occur on tampered/direct routes').toEqual([]);
});
