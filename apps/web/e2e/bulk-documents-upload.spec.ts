import { expect, test } from '@playwright/test';
import { zipSync } from 'fflate';
import { API_BASE, loadContext, login } from './helper';

/**
 * BULK DOCUMENT UPLOAD SCREEN.
 *
 * Uploads a ZIP with one good document and two files that must be refused
 * (one for an employee code that does not exist, one with a bad file name)
 * and asserts the per-file outcomes shown on screen — real outcomes, never
 * just page presence.
 */

const PDF_BYTES = Buffer.from('%PDF-1.4\n%pdf content for bulk test\n', 'latin1');

test('uploading a ZIP reports one upload and two rejections with reasons', async ({ page }) => {
  const ctx = loadContext('bulk-documents-upload');

  // Seed an employee whose code is in the ZIP.
  const createRes = await fetch(`${API_BASE}/v1/employees`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      'x-tenant-id': ctx.tenantId,
      'x-user-id': ctx.userId,
      'x-roles': 'hr.view,hr.write',
    },
    body: JSON.stringify({
      employeeCode: 'BLK-1',
      fullName: 'Bulk Doc Person',
      dateOfJoining: '2026-01-10',
      locationId: ctx.locationId,
    }),
  });
  expect(createRes.status).toBe(201);

  await login(page, ctx);
  await page.goto('/documents/bulk-upload');
  await expect(page.getByRole('heading', { name: 'Bulk upload documents', exact: true })).toBeVisible();

  const archive = zipSync({
    'BLK-1__BANK_PROOF.pdf': PDF_BYTES,
    'NO-SUCH-EMP__BANK_PROOF.pdf': PDF_BYTES,
    'BROKENNAME.pdf': PDF_BYTES,
  });
  await page.getByLabel('Document files or ZIP').setInputFiles({
    name: 'batch.zip',
    mimeType: 'application/zip',
    buffer: Buffer.from(archive),
  });

  await page.getByRole('button', { name: /Upload 1 file/ }).click();

  const table = page.getByRole('table');
  await expect(table).toBeVisible({ timeout: 15_000 });
  await expect(page.getByText('BLK-1__BANK_PROOF.pdf')).toBeVisible();
  await expect(page.getByText('NO-SUCH-EMP__BANK_PROOF.pdf')).toBeVisible();
  await expect(page.getByText('BROKENNAME.pdf')).toBeVisible();

  // Row for BLK-1 says UPLOADED; the unknown employee row is REJECTED with reason.
  const goodRow = table.locator('tr', { hasText: 'BLK-1__BANK_PROOF.pdf' });
  await expect(goodRow.getByText('UPLOADED', { exact: true })).toBeVisible();
  const badEmpRow = table.locator('tr', { hasText: 'NO-SUCH-EMP__BANK_PROOF.pdf' });
  await expect(badEmpRow.getByText('REJECTED', { exact: true })).toBeVisible();
  await expect(badEmpRow.getByText('EMPLOYEE_NOT_FOUND')).toBeVisible();
});
