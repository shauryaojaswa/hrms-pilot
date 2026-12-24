import { test, expect } from '@playwright/test';
import writeXlsxFile from 'write-excel-file/node';
import { loadContext, login, createEmployee, API_BASE } from './helper';

test.describe('Leave upload and opening balance maker-checker UI', () => {
  test('previews and commits a leave upload, then enforces maker-checker on opening balance', async ({ page }) => {
    const ctx = loadContext('leave-upload-ui');
    await login(page, ctx);

    // Ensure leave type PL exists (fresh e2e tenant may not seed leave types).
    // createType requires code and name; other fields default safely.
    const createTypeRes = await page.request.post(`${API_BASE}/v1/leave/types`, {
      headers: {
        'content-type': 'application/json',
        'x-tenant-id': ctx.tenantId,
        'x-user-id': ctx.userId,
        'x-roles': ctx.roles,
      },
      data: {
        code: 'PL',
        name: 'Privilege Leave',
        leaveKind: 'EARNED',
        annualQuota: 12,
        accrualFrequency: 'MONTHLY',
      },
    });
    // 201 created is expected; 409/400 "already exists" is tolerable if rerun against same tenant.
    if (!createTypeRes.ok()) {
      const body = await createTypeRes.text();
      if (!/already|duplicate|exists|unique/i.test(body)) {
        expect(createTypeRes.ok(), `leave type seed failed: ${createTypeRes.status()} ${body}`).toBeTruthy();
      }
    }

    // Seed an employee (helper leaves us on employee detail page).
    const employee = await createEmployee(page, 'LVUI', 'Leave Upload Person', '2026-04-01');

    // --- Test 1: leave upload preview + commit ---
    await page.goto('/leave');
    await expect(page.getByRole('heading', { name: 'Leave', exact: true })).toBeVisible();

    // Build a small synthetic xlsx with one unambiguous single-day leave row.
    // Accepted header aliases include Emp Code / From / To / Days (see leave-upload.ts).
    const workbook = await writeXlsxFile(
      [
        ['Emp Code', 'From', 'To', 'Days'],
        [employee.code, '2027-01-05', '2027-01-05', 1],
      ] as never,
      { sheet: 'Leave' },
    ).toBuffer();

    const uploadCard = page.locator('.card', {
      has: page.getByRole('heading', { name: 'Leave upload from Excel', exact: true }),
    });
    await expect(uploadCard.getByLabel('Leave upload file (.xlsx)')).toBeVisible();
    await uploadCard.getByLabel('Leave upload file (.xlsx)').setInputFiles({
      name: 'leave-upload.xlsx',
      mimeType: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
      buffer: Buffer.from(workbook),
    });

    // Leave type defaults to PL (or first loaded type). Ensure it's PL.
    const typeSelect = uploadCard.getByLabel('Leave type for upload');
    await expect(typeSelect).toBeVisible();
    await typeSelect.selectOption('PL');

    await uploadCard.getByRole('button', { name: 'Preview leave upload' }).click();

    // Preview should show the row and planned counts.
    await expect(uploadCard.getByText(/Rows:\s*1/)).toBeVisible({ timeout: 20_000 });
    await expect(uploadCard.getByText(/Ready to post:\s*1/)).toBeVisible();
    // The preview table should show the row's leave type and date.
    await expect(uploadCard.getByRole('cell', { name: 'PL', exact: true }).first()).toBeVisible();
    await expect(uploadCard.getByRole('cell', { name: '2027-01-05', exact: true }).first()).toBeVisible();

    await uploadCard.getByRole('button', { name: 'Commit leave upload' }).click();
    await expect(uploadCard.getByRole('status').filter({ hasText: 'Leave upload committed' })).toBeVisible({ timeout: 20_000 });
    await expect(uploadCard.getByText(/Rows posted:\s*1/)).toBeVisible();

    // --- Test 2: opening balance maker-checker in UI ---
    const openingCard = page.locator('.card', {
      has: page.getByRole('heading', { name: 'Opening leave balances (maker-checker)', exact: true }),
    });
    await expect(openingCard.getByLabel('Opening employee code')).toBeVisible();

    await openingCard.getByLabel('Opening employee code').fill(employee.code);
    await openingCard.getByLabel('Opening leave type code').fill('PL');
    await openingCard.getByLabel('Opening days').fill('2');
    await openingCard.getByRole('button', { name: 'Add opening row' }).click();
    await expect(openingCard.getByRole('cell', { name: employee.code, exact: true })).toBeVisible();

    await openingCard.getByRole('button', { name: 'Propose opening balance' }).click();
    await expect(openingCard.getByRole('status').filter({ hasText: 'Opening balance batch proposed' })).toBeVisible({ timeout: 20_000 });

    // Batch appears as PENDING with approve/reject actions.
    const pendingRow = openingCard.locator('tr', { hasText: 'PENDING' }).first();
    await expect(pendingRow).toBeVisible({ timeout: 20_000 });
    const approveButton = pendingRow.getByRole('button', { name: /Approve opening batch/ });
    await expect(approveButton).toBeVisible();
    await expect(pendingRow.getByRole('button', { name: /Reject opening batch/ })).toBeVisible();

    // Same user approves their own proposal -> maker-checker refusal shown, batch stays PENDING.
    await approveButton.click();
    await expect(openingCard.getByRole('alert')).toContainText(/Maker-checker/i, { timeout: 20_000 });
    await expect(openingCard.locator('tr', { hasText: 'PENDING' }).first()).toBeVisible();

    // Bonus: a different user can approve the same batch via API, proving the flow works.
    // Extract batch id from the approve button name "Approve opening batch <shortId>" then resolve full id via API list.
    const approveLabel = await approveButton.textContent();
    const shortMatch = (approveLabel ?? '').match(/Approve opening batch\s+([a-f0-9]+)/i);
    expect(shortMatch, `could not read short batch id from "${approveLabel}"`).toBeTruthy();
    const shortBatchId = shortMatch![1];

    const listRes = await page.request.get(`${API_BASE}/v1/leave/opening-balances`, {
      headers: {
        'x-tenant-id': ctx.tenantId,
        'x-user-id': ctx.userId,
        'x-roles': ctx.roles,
      },
    });
    expect(listRes.ok(), `opening balances list failed: ${listRes.status()}`).toBeTruthy();
    const batches = (await listRes.json()) as Array<{ id: string; status: string }>;
    const target = batches.find((b) => b.id.startsWith(shortBatchId) && b.status === 'PENDING');
    expect(target, `pending batch starting with ${shortBatchId} not found`).toBeTruthy();

    const approverUserId = '00000000-0000-4000-8000-000000000099';
    const approveRes = await page.request.post(`${API_BASE}/v1/leave/opening-balances/${target!.id}/approve`, {
      headers: {
        'content-type': 'application/json',
        'x-tenant-id': ctx.tenantId,
        'x-user-id': approverUserId,
        'x-roles': ctx.roles,
      },
      data: {},
    });
    expect(approveRes.ok(), `second-user approve failed: ${approveRes.status()} ${await approveRes.text()}`).toBeTruthy();
    const approveBody = await approveRes.json() as { status?: string; creditedCount?: number };
    expect(approveBody.status).toBe('APPLIED');
    expect(approveBody.creditedCount).toBe(1);

    // Refresh list in UI and confirm it shows APPLIED.
    await page.goto('/leave');
    await expect(openingCard).toBeVisible();
    const appliedRow = openingCard.locator('tr', { hasText: shortBatchId }).first();
    await expect(appliedRow).toContainText('APPLIED', { timeout: 20_000 });
  });
});
