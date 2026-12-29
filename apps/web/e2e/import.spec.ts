import { test, expect } from '@playwright/test';
import writeXlsxFile from 'write-excel-file/node';
import { loadContext, login } from './helper';

const XLSX_MIME = 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet';
const HEADERS = [
  'Project', 'Emp Code', 'Emp Name', 'Father name', 'DOB', 'DOJ', 'DOL', 'Gender',
  'Present Address', 'City', 'State', 'Permanent Address', 'City ', 'State',
  'Mobile No', 'Aadhar Card No', 'Pan No', 'Bank No', 'IFSC Code', 'UAN No', 'PF Account No', 'ESIC N0',
];

function empRow(code: string, name: string, pan: string | null, bank: string): string[] {
  const panCol = pan ?? '';
  return [
    'Unit 1', code, name, 'Father Name', '1990-01-05', '2026-04-01', '', 'MALE',
    '12 MG Road', 'Bengaluru', 'Karnataka', '', '', '',
    '9822000011', '', panCol, bank, 'HDFC0001234', '', '', '',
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

  const base = `E${Date.now().toString().slice(-8)}`;
  const codeA = `${base}A`;
  const codeB = `${base}B`;
  const rows = [
    HEADERS,
    empRow(codeA, 'Alpha Master Employee', 'QZKAB9911R', '66010000055'),
    empRow(codeB, 'Beta Master Employee', null, '66010000056'),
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
  await page.getByLabel('Required setting for Pan No').selectOption('optional');
  await page.getByRole('button', { name: 'Import file', exact: true }).click();
  await expect(page.getByText(/missing required: Pan No/)).toHaveCount(0, { timeout: 30_000 });

  await page.goto('/employees');
  await expect(page.getByText(codeA, { exact: true }).filter({ visible: true }).first()).toBeVisible({ timeout: 20_000 });
  await expect(page.getByText(codeB, { exact: true }).filter({ visible: true }).first()).toBeVisible({ timeout: 20_000 });
});
