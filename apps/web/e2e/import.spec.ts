import { test, expect } from '@playwright/test';
import writeXlsxFile from 'write-excel-file/node';
import { loadContext, login } from './helper';

const XLSX_MIME = 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet';
const HEADERS = [
  'Project', 'Emp Code', 'Emp Name', 'Father name', 'DOB', 'DOJ', 'DOL', 'Gender',
  'Present Address', 'City', 'State', 'Permanent Address', 'City ', 'State',
  'Mobile No', 'Email', 'Aadhar Card No', 'Pan No', 'Bank No', 'IFSC Code', 'UAN No', 'PF Account No', 'ESIC N0',
];

function empRow(code: string, name: string, pan: string | null, bank: string, email: string | null): string[] {
  const panCol = pan ?? '';
  const emailCol = email ?? '';
  return [
    'Unit 1', code, name, 'Father Name', '1990-01-05', '2026-04-01', '', 'MALE',
    '12 MG Road', 'Bengaluru', 'Karnataka', '', '', '',
    '9822000011', emailCol, '', panCol, bank, 'HDFC0001234', '', '', '',
  ];
}

/**
 * The Employee Master .xlsx import journey: upload in the Employee Master
 * format and switch a column between required and optional right on the page.
 */
test('import employees from Employee Master xlsx with page required toggle', async ({ page }) => {
  const ctx = loadContext('employees');
  await login(page, ctx);

  await page.goto('/employees/import');
  await expect(page.getByRole('heading', { name: 'Import employees' })).toBeVisible();
  await expect(page.getByText('2 · Expected columns', { exact: true })).toBeVisible();
  await expect(page.getByText('Emp Name', { exact: true }).first()).toBeVisible();
  await expect(page.getByText('Email', { exact: true }).first()).toBeVisible();

  // Email row: required by default and the required/optional select is wide enough to show its text.
  const emailSelect = page.getByLabel('Required setting for Email');
  await expect(emailSelect).toHaveValue('required');
  const emailSelectBox = await emailSelect.boundingBox();
  expect(emailSelectBox?.width ?? 0).toBeGreaterThanOrEqual(115);
  await emailSelect.selectOption('optional');
  await expect(emailSelect).toHaveValue('optional');
  await emailSelect.selectOption('required');
  await expect(emailSelect).toHaveValue('required');

  const base = `E${Date.now().toString().slice(-8)}`;
  const codeA = `${base}A`;
  const codeB = `${base}B`;
  const rows = [
    HEADERS,
    empRow(codeA, 'Alpha Master Employee', 'QZKAB9911R', '66010000055', `${codeA.toLowerCase()}@example.com`),
    empRow(codeB, 'Beta Master Employee', null, '66010000056', `${codeB.toLowerCase()}@example.com`),
  ];
  const buffer = await writeXlsxFile(rows, { sheet: 'Employee Master' }).toBuffer();

  // 1. Mark Pan No required on the page: row without PAN must be rejected on the server.
  await page.getByLabel('Required setting for Pan No').selectOption('required');
  await page.setInputFiles('input[type="file"]', { name: 'employee-master.xlsx', mimeType: XLSX_MIME, buffer });
  await page.getByRole('button', { name: 'Import file', exact: true }).click();

  await expect(page.getByText('Employees created', { exact: true })).toBeVisible({ timeout: 30_000 });
  await expect(page.getByText('Rejected rows', { exact: true })).toBeVisible();
  await expect(page.getByText(/missing required: Pan No/).first()).toBeVisible();

  // 2. Switch Pan No to optional on the SAME page and import again: the blank-PAN row now imports.
  // Wait for the actual second import HTTP response AND rendered result before navigating to
  // /employees. Checking only that the old error text disappeared was racy: the page clears
  // `result` the moment the new upload starts, so navigation could cancel the in-flight import.
  await page.getByLabel('Required setting for Pan No').selectOption('optional');
  const secondImportP = page.waitForResponse(
    (r) => r.request().method() === 'POST' && r.url().includes('/v1/employee-imports/master-xlsx'),
    { timeout: 60_000 },
  );
  await page.getByRole('button', { name: 'Import file', exact: true }).click();
  const secondImport = await secondImportP;
  expect(secondImport.status()).toBeLessThan(300);
  const secondBody = (await secondImport.json()) as { imported?: { employees?: number } };
  expect(Number(secondBody.imported?.employees ?? 0)).toBe(1);
  await expect(page.getByText(/UPLOADED & IMPORTED SUCCESSFULLY/)).toBeVisible({ timeout: 30_000 });
  await expect(page.getByText(/missing required: Pan No/)).toHaveCount(0);

  await page.goto('/employees');
  await expect(page.getByText(codeA, { exact: true }).filter({ visible: true }).first()).toBeVisible({ timeout: 20_000 });
  await expect(page.getByText(codeB, { exact: true }).filter({ visible: true }).first()).toBeVisible({ timeout: 20_000 });
});

test('import page has no horizontal overflow at 390px and keeps only non-destructive controls', async ({ page }) => {
  const ctx = loadContext('employees');
  await login(page, ctx);
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto('/employees/import');
  await expect(page.getByRole('heading', { name: 'Import employees' })).toBeVisible();

  const assertNoHorizontalOverflow = async (stage: string) => {
    const metrics = await page.evaluate(() => ({
      scrollWidth: document.documentElement.scrollWidth,
      innerWidth: window.innerWidth,
    }));
    expect(metrics.scrollWidth, `${stage}: ${JSON.stringify(metrics)}`).toBeLessThanOrEqual(metrics.innerWidth + 1);
  };

  await assertNoHorizontalOverflow('initial load');

  const emailSelect = page.getByLabel('Required setting for Email');
  await expect(emailSelect).toHaveValue('required');
  await emailSelect.selectOption('optional');
  await expect(emailSelect).toHaveValue('optional');
  await assertNoHorizontalOverflow('after toggling a select');

  const headerOnly = await writeXlsxFile([HEADERS], { sheet: 'Employee Master' }).toBuffer();
  await page.setInputFiles('input[type="file"]', {
    name: 'employee-master.xlsx',
    mimeType: XLSX_MIME,
    buffer: headerOnly,
  });
  await expect(page.getByText(/FILE SELECTED/)).toBeVisible();
  await assertNoHorizontalOverflow('after mocked file selection');

  // Non-destructive controls only: no delete/clear-employees or undo-import actions.
  await expect(page.getByRole('button', { name: 'Import file', exact: true })).toBeVisible();
  await expect(page.getByRole('button', { name: 'Remove selected file', exact: true })).toBeEnabled();
  await expect(page.getByRole('button', { name: 'Clear status', exact: true })).toBeVisible();
  await expect(page.getByRole('button', { name: 'Download template', exact: true })).toBeVisible();
  await expect(page.getByRole('button', { name: /delete|clear employees|undo import/i })).toHaveCount(0);
});
