import { expect, test, type Page } from '@playwright/test';
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import pg from 'pg';
import writeXlsxFile from 'write-excel-file/node';
import { API_BASE, createEmployee } from './helper';

/**
 * GATE O-A (companies and onboarding) at full scale.
 *
 * One operator provisions three companies and onboards 1,200 synthetic
 * employees (300 / 400 / 500) through the UI - manual and Excel - with no
 * developer SQL. Each company has its own fields and document checklist. The
 * missing-document report downloads as Excel and PDF. Nothing of one company
 * is visible in another.
 */

const OWNER_URL =
  process.env.DATABASE_URL ?? 'postgres://postgres:hrms_dev_only@localhost:55432/hrms';
const owner = new pg.Client({ connectionString: OWNER_URL });

const RUN = `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
const OPERATOR_SUB = `gateoa-op-${RUN}`;

const REQUIRED_ROLES = [
  'hr.view',
  'hr.write',
  'payroll.view',
  'payroll.run',
  'payroll.approve',
  'payroll.export',
] as const;

const XLSX_CONTENT_TYPE =
  'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet';

const SIZES = [300, 400, 500] as const;

type CompanyKey = 'one' | 'two' | 'three';

interface Company {
  key: CompanyKey;
  name: string;
  tenantId: string;
  userId: string;
  roles: string[];
  locationId: string;
}

const companies: Company[] = [];
let operatorId = '';
const manualCodes: string[] = [];

/* ────────────────────────────── API plumbing ────────────────────────────── */

interface ApiResult {
  status: number;
  json: any;
  text: string;
}

async function apiCall(company: Company, path: string, options: { method?: string; body?: unknown; roles?: readonly string[]; userId?: string } = {}): Promise<ApiResult> {
  const response = await fetch(`${API_BASE}${path}`, {
    method: options.method ?? 'GET',
    headers: {
      'content-type': 'application/json',
      'x-tenant-id': company.tenantId,
      'x-user-id': options.userId ?? company.userId,
      'x-roles': (options.roles ?? company.roles).join(','),
    },
    body: options.body === undefined ? undefined : JSON.stringify(options.body),
  });
  const text = await response.text();
  let json: any = null;
  try {
    json = text.length > 0 ? JSON.parse(text) : null;
  } catch {
    json = null;
  }
  return { status: response.status, json, text };
}

async function employeeCodes(company: Company, search: string): Promise<string[]> {
  const res = await apiCall(company, `/v1/employees?search=${encodeURIComponent(search)}&pageSize=200`, {
    roles: ['hr.view'],
  });
  expect(res.status, res.text).toBe(200);
  return ((res.json.items ?? []) as Array<{ employeeCode: string }>)
    .map((employee) => employee.employeeCode)
    .sort();
}

/* ─────────────────────────────── the browser ─────────────────────────────── */

async function devIdentity(page: Page): Promise<{ tenantId: string; userId: string; roles: string; operatorSub: string | null }> {
  return page.evaluate(() => ({
    tenantId: window.localStorage.getItem('hrms.dev.tenantId') ?? '',
    userId: window.localStorage.getItem('hrms.dev.userId') ?? '',
    roles: window.localStorage.getItem('hrms.dev.roles') ?? '',
    operatorSub: window.localStorage.getItem('hrms.dev.operatorSub'),
  }));
}

function identityHeaders(identity: { tenantId: string; userId: string; roles: string; operatorSub: string | null }): Record<string, string> {
  const headers: Record<string, string> = {
    'x-tenant-id': identity.tenantId,
    'x-user-id': identity.userId,
    'x-roles': identity.roles,
  };
  if (identity.operatorSub) headers['x-operator-sub'] = identity.operatorSub;
  return headers;
}

async function signIn(page: Page, company: Company, operatorSub?: string): Promise<void> {
  await page.goto('/login');
  await page.getByLabel('Tenant UUID').fill(company.tenantId);
  await page.getByLabel('User UUID').fill(company.userId);
  await page.getByLabel('Roles (comma separated)').fill(company.roles.join(','));
  if (operatorSub) await page.getByLabel('Operator subject (dev)').fill(operatorSub);
  await page.getByRole('button', { name: 'Sign in' }).click();
  await expect(page).toHaveURL('/');
  await expect(page.getByRole('heading', { name: 'Dashboard' })).toBeVisible({ timeout: 20_000 });
}

async function switchCompany(page: Page, target: Company): Promise<void> {
  const switcher = page.getByLabel('Company', { exact: true });
  await expect(switcher).toBeVisible();
  const answered = page.waitForResponse(
    (response) =>
      response.url().includes('/v1/auth/switch-tenant') && response.request().method() === 'POST',
  );
  await page.waitForLoadState('load');
  const reloaded = page.waitForEvent('load');
  await switcher.selectOption(target.tenantId);
  const response = await answered;
  expect(response.status()).toBe(201);
  await reloaded;
  const identity = await devIdentity(page);
  expect(identity.tenantId).toBe(target.tenantId);
  expect(identity.userId).toBe(target.userId);
  expect(identity.operatorSub).toBeTruthy();
  await expect(page).toHaveURL('/');
  await expect(switcher).toHaveValue(target.tenantId, { timeout: 30_000 });
}

/* ──────────────────────────── data arranging ──────────────────────────── */

test.describe('gate-o-a-scale', () => {
  test.describe.configure({ mode: 'serial', timeout: 540_000 });

  test.beforeAll(async () => {
    await owner.connect();

    const operator = await owner.query<{ id: string }>(
      `INSERT INTO platform_operators (cognito_sub, display_name) VALUES ($1, $2) RETURNING id`,
      [OPERATOR_SUB, 'Gate O-A Operator'],
    );
    operatorId = operator.rows[0]!.id;

    const specs: Array<{ key: CompanyKey; name: string }> = [
      { key: 'one', name: `it_gateoa_one_${RUN}` },
      { key: 'two', name: `it_gateoa_two_${RUN}` },
      { key: 'three', name: `it_gateoa_three_${RUN}` },
    ];

    for (const spec of specs) {
      const response = await fetch(`${API_BASE}/v1/platform/tenants`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-operator-sub': OPERATOR_SUB },
        body: JSON.stringify({
          name: spec.name,
          legalEntityName: `${spec.name} Pvt Ltd`,
          states: ['MH'],
          payrollStartDate: '2025-04-01',
          cycle: { kind: 'CALENDAR_MONTH', payDay: 1 },
        }),
      });
      const text = await response.text();
      expect(response.status, text).toBe(201);
      const body = JSON.parse(text) as { tenantId: string; userId: string; roles: string[]; reused: boolean };
      expect(body.reused).toBe(false);
      for (const role of REQUIRED_ROLES) expect(body.roles).toContain(role);

      const location = await owner.query<{ id: string }>(
        `SELECT id FROM work_locations WHERE tenant_id = $1 ORDER BY name LIMIT 1`,
        [body.tenantId],
      );
      expect(location.rows[0]?.id, 'the starter kit created no work location').toBeTruthy();

      companies.push({
        key: spec.key,
        name: spec.name,
        tenantId: body.tenantId,
        userId: body.userId,
        roles: body.roles,
        locationId: location.rows[0]!.id,
      });
    }
  });

  test.afterAll(async () => {
    try {
      for (const company of companies) {
        await owner.query('SELECT purge_tenant($1)', [company.tenantId]).catch(() => undefined);
      }
      if (operatorId) {
        await owner.query('DELETE FROM platform_operators WHERE id = $1', [operatorId]).catch(() => undefined);
      }
    } finally {
      await owner.end().catch(() => undefined);
    }
  });

  test('operator provisions 3 companies with distinct checklists and field sets', async ({ page }) => {
    const one = companies[0]!;
    const two = companies[1]!;

    // Company 1 gets a custom document type and a custom field; company 2 does not.
    const docType = await apiCall(one, '/v1/documents/types', {
      method: 'POST',
      roles: ['hr.write'],
      body: { code: 'GATEOA_EXTRA', label: 'Gate O-A Extra' },
    });
    expect(docType.status, docType.text).toBe(201);

    const field = await apiCall(one, '/v1/employee-fields', {
      method: 'POST',
      roles: ['hr.write'],
      body: { fieldKey: 'gateoa_field', label: 'Gate O-A Field', section: 'PERSONAL', dataType: 'TEXT' },
    });
    expect(field.status, field.text).toBe(201);

    // Per-company difference: company 1 has them, company 2 does not.
    const types1 = await apiCall(one, '/v1/documents/types', { roles: ['hr.view'] });
    expect(types1.status, types1.text).toBe(200);
    const typeCodes1 = (types1.json.items ?? []).map((t: any) => t.code);
    expect(typeCodes1).toContain('GATEOA_EXTRA');
    expect(typeCodes1.length).toBeGreaterThanOrEqual(9);

    const types2 = await apiCall(two, '/v1/documents/types', { roles: ['hr.view'] });
    expect(types2.status, types2.text).toBe(200);
    const typeCodes2 = (types2.json.items ?? []).map((t: any) => t.code);
    expect(typeCodes2).not.toContain('GATEOA_EXTRA');

    const fields1 = await apiCall(one, '/v1/employee-fields', { roles: ['hr.view'] });
    expect(fields1.status, fields1.text).toBe(200);
    const fieldKeys1 = (fields1.json.items ?? []).map((f: any) => f.fieldKey);
    expect(fieldKeys1).toContain('gateoa_field');
    expect(fieldKeys1.length).toBeGreaterThanOrEqual(16);

    const fields2 = await apiCall(two, '/v1/employee-fields', { roles: ['hr.view'] });
    expect(fields2.status, fields2.text).toBe(200);
    const fieldKeys2 = (fields2.json.items ?? []).map((f: any) => f.fieldKey);
    expect(fieldKeys2).not.toContain('gateoa_field');

    // Sign in as the operator and prove the switcher offers all three companies.
    await signIn(page, one, OPERATOR_SUB);
    const switcher = page.getByLabel('Company', { exact: true });
    await expect(switcher).toBeVisible();
    await expect(switcher.locator('option')).toHaveCount(3);
  });

  test('manual onboarding of one employee per company through the UI stays isolated', async ({ page }) => {
    const one = companies[0]!;
    await signIn(page, one, OPERATOR_SUB);

    for (let i = 0; i < companies.length; i++) {
      const company = companies[i]!;
      if (i > 0) await switchCompany(page, company);

      const { code } = await createEmployee(page, `MANUAL${i + 1}`, `Manual Person ${i + 1}`);
      manualCodes.push(code);

      // Visible in its own company.
      expect(await employeeCodes(company, code)).toContain(code);

      // Absent from the other two companies.
      for (let j = 0; j < companies.length; j++) {
        if (j === i) continue;
        expect(await employeeCodes(companies[j]!, code)).not.toContain(code);
      }
    }
  });

  test('Excel onboarding through the import wizard UI at 300 / 400 / 500 scale', async ({ page }) => {
    test.setTimeout(540_000);
    const one = companies[0]!;
    await signIn(page, one, OPERATOR_SUB);

    for (let i = 0; i < companies.length; i++) {
      const company = companies[i]!;
      const size = SIZES[i];
      if (i > 0) await switchCompany(page, company);

      // Build a real .xlsx in memory: only the headers that produce CREATE with
      // no PAN/Aadhaar, so there are no identifier collisions.
      const rows: Array<Array<string>> = [['Emp Code', 'Employee Name', 'DOJ']];
      for (let n = 1; n <= size; n++) {
        rows.push([`GOA${i + 1}-${String(n).padStart(4, '0')}`, `Person ${i + 1} ${n}`, '2025-04-01']);
      }
      const workbook = await writeXlsxFile(rows, { sheet: 'Employees' }).toBuffer();

      await page.goto('/employees/import-v2');
      await expect(page.getByRole('heading', { name: 'Import employees from a workbook' })).toBeVisible();

      await page.getByLabel('Workbook (.xlsx)').setInputFiles({
        name: 'scale.xlsx',
        mimeType: XLSX_CONTENT_TYPE,
        buffer: workbook,
      });
      await page.getByLabel('Work location').selectOption({ index: 1 });

      await page.getByRole('button', { name: 'Preview workbook' }).click();

      const countsRegion = page.getByRole('region', { name: 'Preview counts' });
      await expect(countsRegion).toBeVisible({ timeout: 120_000 });
      const createCard = countsRegion.locator('.card').filter({ hasText: 'To create' });
      await expect(createCard.getByText(String(size), { exact: true })).toBeVisible({ timeout: 30_000 });

      await page.getByRole('button', { name: 'Commit import' }).click();

      const resultsRegion = page.getByRole('region', { name: 'Commit results' });
      await expect(resultsRegion).toBeVisible({ timeout: 300_000 });
      const createdCard = resultsRegion.locator('.card').filter({ hasText: 'Created' });
      await expect(createdCard.getByText(String(size), { exact: true })).toBeVisible({ timeout: 30_000 });
      const failedCard = resultsRegion.locator('.card').filter({ hasText: 'Failed' });
      await expect(failedCard.getByText('0', { exact: true })).toBeVisible({ timeout: 30_000 });

      // Per-company total: 1 manual + size Excel.
      const listRes = await apiCall(company, '/v1/employees?pageSize=200&page=1', { roles: ['hr.view'] });
      expect(listRes.status, listRes.text).toBe(200);
      expect(listRes.json.total).toBe(1 + size);

      // No other company's GOA codes leak into this company's list.
      for (let j = 0; j < companies.length; j++) {
        if (j === i) continue;
        const otherPrefix = `GOA${j + 1}-`;
        const searchRes = await apiCall(company, `/v1/employees?search=${encodeURIComponent(otherPrefix)}&pageSize=200&page=1`, {
          roles: ['hr.view'],
        });
        expect(searchRes.status, searchRes.text).toBe(200);
        const leaked = ((searchRes.json.items ?? []) as Array<{ employeeCode: string }>)
          .map((e) => e.employeeCode)
          .filter((c) => c.startsWith(otherPrefix));
        expect(leaked).toEqual([]);
      }
    }
  });

  test('missing-document report downloads as Excel and PDF and never leaks across companies', async ({ page }) => {
    const one = companies[0]!;
    const two = companies[1]!;

    await signIn(page, one, OPERATOR_SUB);
    await page.goto('/reports/documents');
    await expect(page.getByRole('heading', { name: 'Missing documents' })).toBeVisible();

    // Excel download through the UI button.
    const xlsxDownloadPromise = page.waitForEvent('download');
    await page.getByRole('button', { name: 'Download Excel' }).click();
    const xlsxDownload = await xlsxDownloadPromise;
    expect(xlsxDownload.suggestedFilename()).toContain('.xlsx');
    const xlsxPath = await xlsxDownload.path();
    if (!xlsxPath) throw new Error('the downloaded Excel report has no path on disk');
    const xlsxBytes = readFileSync(xlsxPath);
    expect(xlsxBytes.length).toBeGreaterThan(0);
    expect(xlsxBytes.subarray(0, 2).toString('latin1')).toBe('PK');

    // PDF download through the UI button.
    const pdfDownloadPromise = page.waitForEvent('download');
    await page.getByRole('button', { name: 'Download PDF' }).click();
    const pdfDownload = await pdfDownloadPromise;
    expect(pdfDownload.suggestedFilename()).toContain('.pdf');
    const pdfPath = await pdfDownload.path();
    if (!pdfPath) throw new Error('the downloaded PDF report has no path on disk');
    const pdfBytes = readFileSync(pdfPath);
    expect(pdfBytes.length).toBeGreaterThan(0);
    expect(pdfBytes.subarray(0, 4).toString('latin1')).toBe('%PDF');

    // Report JSON for company 1: contains company 1 codes, none from 2 or 3.
    const identity1 = await devIdentity(page);
    const report1Res = await fetch(`${API_BASE}/v1/documents/missing`, {
      headers: identityHeaders(identity1),
    });
    expect(report1Res.ok).toBe(true);
    const report1 = (await report1Res.json()) as { rows: Array<{ employeeCode: string }> };
    const codes1 = report1.rows.map((r) => r.employeeCode);
    expect(codes1.length).toBeGreaterThan(0);
    expect(codes1.some((c) => c.startsWith('GOA1-'))).toBe(true);
    expect(codes1.some((c) => c.startsWith('GOA2-'))).toBe(false);
    expect(codes1.some((c) => c.startsWith('GOA3-'))).toBe(false);

    // Switch to company 2: its report must not contain company 1 codes.
    await switchCompany(page, two);
    const identity2 = await devIdentity(page);
    const report2Res = await fetch(`${API_BASE}/v1/documents/missing`, {
      headers: identityHeaders(identity2),
    });
    expect(report2Res.ok).toBe(true);
    const report2 = (await report2Res.json()) as { rows: Array<{ employeeCode: string }> };
    const codes2 = report2.rows.map((r) => r.employeeCode);
    expect(codes2.some((c) => c.startsWith('GOA1-'))).toBe(false);
  });
});