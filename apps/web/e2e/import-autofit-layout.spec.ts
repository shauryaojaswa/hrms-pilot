import { test, expect, type Page } from '@playwright/test';
import AxeBuilder from '@axe-core/playwright';

/**
 * Self-contained mocked-API UI journey for the employee import page's
 * auto-fit layout controls and "Layout matched from your file" summary.
 *
 * Uses the localStorage dev identity directly and Playwright route mocks — no
 * DB, backend or real workbook parsing is exercised here (the real-API
 * journey stays in import.spec.ts).
 */

const XLSX_MIME = 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet';
const FAKE_WORKBOOK = Buffer.from('mocked-xlsx-bytes-for-route-intercepted-upload');

function corsHeadersFor(request: { headers(): Record<string, string> }): Record<string, string> {
  const reqHeaders = request.headers();
  return {
    'access-control-allow-origin': reqHeaders['origin'] || 'http://localhost:3001',
    'access-control-allow-credentials': 'true',
    'access-control-allow-methods': 'GET,POST,PATCH,DELETE,OPTIONS',
    'access-control-allow-headers':
      reqHeaders['access-control-request-headers'] ||
      'Content-Type, Authorization, X-Tenant-Id, X-User-Id, X-Roles, X-Operator-Sub',
  };
}

interface FieldRow {
  key: string;
  header: string;
  colLetter: string;
  label: string;
  required: boolean;
  inFile: boolean;
  provided: number;
  missing: number;
  invalid: number;
  autoRelaxed?: boolean;
}

const BASE_FIELDS: Array<[string, string, string, string]> = [
  ['project', 'Project', 'A', 'Project'],
  ['employeeCode', 'Emp Code', 'B', 'Emp Code'],
  ['fullName', 'Emp Name', 'C', 'Emp Name'],
  ['fatherName', 'Father name', 'D', 'Father name'],
  ['dateOfBirth', 'DOB', 'E', 'DOB'],
  ['dateOfJoining', 'DOJ', 'F', 'DOJ'],
  ['dateOfExit', 'DOL', 'G', 'DOL'],
  ['gender', 'Gender', 'H', 'Gender'],
  ['presentAddress', 'Present Address', 'I', 'Present Address'],
  ['city', 'City', 'J', 'City (present)'],
  ['state', 'State', 'K', 'State'],
  ['permanentAddress', 'Permanent Address', 'L', 'Permanent Address'],
  ['permanentCity', 'City ', 'M', 'City (permanent)'],
  ['permanentState', 'State', 'N', 'State (permanent)'],
  ['mobile', 'Mobile No', 'O', 'Mobile No'],
  ['email', 'Email', 'P', 'Email'],
  ['aadhaar', 'Aadhar Card No', 'Q', 'Aadhar Card No'],
  ['pan', 'Pan No', 'R', 'Pan No'],
  ['bankAccountNumber', 'Bank No', 'S', 'Bank No'],
  ['ifsc', 'IFSC Code', 'T', 'IFSC Code'],
  ['uan', 'UAN No', 'U', 'UAN No'],
  ['pfAccountNumber', 'PF Account No', 'V', 'PF Account No'],
  ['esicNumber', 'ESIC N0', 'W', 'ESIC N0'],
];

/** 23 field-check rows; DOJ and Email are absent from the file but auto-relaxed. */
function buildFieldSummary(): FieldRow[] {
  return BASE_FIELDS.map(([key, header, colLetter, label]) => {
    const relaxed = key === 'dateOfJoining' || key === 'email';
    return {
      key,
      header,
      colLetter,
      label,
      required: !relaxed && (key === 'employeeCode' || key === 'fullName'),
      inFile: !relaxed,
      provided: relaxed ? 0 : 5,
      missing: 0,
      invalid: 0,
      ...(relaxed ? { autoRelaxed: true } : {}),
    };
  });
}

function successOutcome(overrides: { unmappedColumns?: string[] } = {}) {
  return {
    importId: 'imp-mock-1',
    importedAt: '2026-12-30T10:00:00.000Z',
    imported: { employees: 5, bankAccounts: 5, active: 5, draft: 0 },
    skipped: 0,
    skippedExisting: 0,
    errors: [],
    warnings: [],
    skippedSheets: [],
    unmappedColumns: overrides.unmappedColumns ?? ['bank Name'],
    results: [],
    fieldSummary: buildFieldSummary(),
    layout: {
      sheetsUsed: ['Sheet1'],
      skippedSheets: [],
      headerRows: [{ sheet: 'Sheet1', rowNumber: 1 }],
      matchedColumnsCount: 15,
      unmappedColumns: overrides.unmappedColumns ?? ['bank Name'],
      skippedInstructionOrBlankRows: 2,
      skippedFooterRows: 0,
      relaxMissingColumns: true,
      autoRelaxedColumns: ['DOJ', 'Email'],
      defaultDojApplied: 5,
    },
  };
}

interface ImportMockState {
  queries: Array<Record<string, string>>;
}

/**
 * Mounts an unauthenticated mocked API for /employees/import.
 * `respond` decides what POST master-xlsx answers with.
 */
async function mountImportMock(
  page: Page,
  respond: (search: URLSearchParams) => { status: number; body: unknown },
): Promise<ImportMockState> {
  const state: ImportMockState = { queries: [] };

  await page.addInitScript(() => {
    window.localStorage.setItem('hrms.dev.tenantId', '11111111-1111-4111-8111-000000000001');
    window.localStorage.setItem('hrms.dev.userId', '99999999-9999-4999-8999-000000000099');
    window.localStorage.setItem('hrms.dev.roles', 'hr.view,hr.write');
  });

  // Playwright matches routes in reverse registration order: catch-all FIRST.
  await page.route('**/v1/**', async (route) => {
    const headers = corsHeadersFor(route.request());
    if (route.request().method() === 'OPTIONS') {
      await route.fulfill({ status: 204, headers, body: '' });
      return;
    }
    await route.fulfill({
      status: 200,
      contentType: 'application/json',
      headers,
      body: JSON.stringify({ items: [] }),
    });
  });

  await page.route('**/v1/employee-imports/master-xlsx*', async (route) => {
    const headers = corsHeadersFor(route.request());
    if (route.request().method() === 'OPTIONS') {
      await route.fulfill({ status: 204, headers, body: '' });
      return;
    }
    const search = new URL(route.request().url()).searchParams;
    const captured: Record<string, string> = {};
    search.forEach((value, key) => {
      captured[key] = value;
    });
    state.queries.push(captured);
    const reply = respond(search);
    await route.fulfill({
      status: reply.status,
      contentType: 'application/json',
      headers,
      body: JSON.stringify(reply.body),
    });
  });

  return state;
}

async function chooseFakeWorkbook(page: Page, name = "Employee's onboarding (1).xlsx") {
  await page.setInputFiles('input[type="file"]', {
    name,
    mimeType: XLSX_MIME,
    buffer: FAKE_WORKBOOK,
  });
}

test('Auto-fit defaults ON, sends relaxMissingColumns + defaultDoj, and renders the layout summary', async ({ page }) => {
  const state = await mountImportMock(page, () => ({ status: 200, body: successOutcome() }));
  await page.goto('/employees/import');

  const autoFit = page.getByLabel(/Auto-fit/);
  const defaultDoj = page.getByLabel('Default joining date (optional)');
  expect(await page.getByLabel('Default joining date (optional)').count()).toBe(1);
  await expect(autoFit).toBeVisible();
  await expect(autoFit).toBeChecked();
  await expect(defaultDoj).toBeVisible();

  await defaultDoj.fill('2026-04-15');
  await chooseFakeWorkbook(page);
  await expect(page.getByText(/FILE SELECTED/)).toBeVisible();
  await page.getByRole('button', { name: 'Import file', exact: true }).click();

  // Status banner: success and the saved counts.
  await expect(page.getByText(/UPLOADED & IMPORTED SUCCESSFULLY/)).toBeVisible();
  await expect(page.getByText(/5 employees saved/)).toBeVisible();

  // Layout summary card.
  await expect(page.getByRole('heading', { name: 'Layout matched from your file' })).toBeVisible();
  const layoutCard = page.locator('.card', { has: page.getByRole('heading', { name: 'Layout matched from your file' }) });
  await expect(layoutCard).toContainText('Sheet: Sheet1');
  await expect(layoutCard).toContainText('Header row: 1');
  await expect(layoutCard).toContainText('Matched 15 of 23 master fields');
  await expect(layoutCard).toContainText('Not in your file, so required check auto-relaxed: DOJ, Email');
  await expect(layoutCard).toContainText('Applied default joining date to 5 row(s) with blank DOJ');
  await expect(layoutCard).toContainText('bank Name');
  await expect(layoutCard).toContainText('2 row(s) ignored so they never import');

  // Field check rows for DOJ and Email show the auto-relaxed setting badge
  // and the missing-column text (not flagged as a problem).
  const fieldCheck = page.locator('.card', { has: page.getByRole('heading', { name: /Field check/ }) });
  await expect(fieldCheck.getByText('auto-relaxed').first()).toBeVisible();
  await expect(fieldCheck.getByText('Column not found in file').first()).toBeVisible();

  expect(state.queries).toHaveLength(1);
  expect(state.queries[0]!.relaxMissingColumns).toBe('1');
  expect(state.queries[0]!.defaultDoj).toBe('2026-04-15');

  // Clear status, turn Auto-fit OFF, clear the date, and import again.
  await page.getByRole('button', { name: 'Clear status', exact: true }).click();
  await expect(page.getByRole('heading', { name: 'Layout matched from your file' })).toHaveCount(0);
  await expect(page.getByText(/NOT UPLOADED YET/)).toBeVisible();

  await autoFit.uncheck();
  await expect(autoFit).not.toBeChecked();
  await defaultDoj.fill('');
  await expect(defaultDoj).toHaveValue('');
  await chooseFakeWorkbook(page);
  await page.getByRole('button', { name: 'Import file', exact: true }).click();
  await expect(page.getByRole('heading', { name: 'Layout matched from your file' })).toBeVisible();
  await expect.poll(() => state.queries.length).toBe(2);

  expect(state.queries[1]!.relaxMissingColumns).toBe('0');
  expect(state.queries[1]!.defaultDoj).toBeUndefined();
});

test('specific 0-row server 400 message is shown in full in the UPLOAD FAILED banner', async ({ page }) => {
  const message =
    'Found 15 matching employee columns on sheet "Sheet1" at header row 1, but no employee data rows were filled in (skipped 2 instruction rows). Please fill employee details below the header row and upload again.';
  await mountImportMock(page, () => ({ status: 400, body: { message } }));
  await page.goto('/employees/import');

  await chooseFakeWorkbook(page);
  await page.getByRole('button', { name: 'Import file', exact: true }).click();

  const status = page.getByRole('status');
  await expect(status).toContainText('UPLOAD FAILED');
  await expect(status).toContainText('Found 15 matching employee columns on sheet "Sheet1" at header row 1');
  await expect(status).toContainText('no employee data rows were filled in');
  await expect(status).toContainText(message);
  // No layout card is rendered for a failed upload.
  await expect(page.getByRole('heading', { name: 'Layout matched from your file' })).toHaveCount(0);
});

test('mobile 390px: new controls and layout card cause no horizontal overflow and pass axe', async ({ page }) => {
  const longUnmapped = [
    'bank Name',
    'Employee Father Full Name As Per Aadhaar Card',
    'Emergency Contact Mobile Number With Country Code',
    'Previous Employer Experience Certificate Reference Number',
    'Reporting Manager Employee Code And Full Name',
    'Highest Qualification And University Name',
    'Blood Group And Allergies Notes',
    'Shift Preference And Weekly Off Day',
    'Uniform Size And Safety Shoe Number',
    'Extra Column Number Ten That Is Quite Long Indeed',
  ];
  await mountImportMock(page, () => ({ status: 200, body: successOutcome({ unmappedColumns: longUnmapped }) }));
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto('/employees/import');
  await expect(page.getByRole('heading', { name: 'Import employees' })).toBeVisible();

  const assertNoOverflow = async (stage: string) => {
    const metrics = await page.evaluate(() => ({
      scrollWidth: document.documentElement.scrollWidth,
      innerWidth: window.innerWidth,
    }));
    expect(metrics.scrollWidth, `${stage}: ${JSON.stringify(metrics)}`).toBeLessThanOrEqual(metrics.innerWidth + 1);
  };

  await assertNoOverflow('initial load with new controls');

  await chooseFakeWorkbook(page);
  await page.getByRole('button', { name: 'Import file', exact: true }).click();
  await expect(page.getByRole('heading', { name: 'Layout matched from your file' })).toBeVisible();
  const layoutCard = page.locator('.card', { has: page.getByRole('heading', { name: 'Layout matched from your file' }) });
  await expect(layoutCard).toContainText('+2 more');
  await assertNoOverflow('with layout summary rendered');

  expect((await new AxeBuilder({ page }).analyze()).violations).toEqual([]);
});

test('action buttons meet the 44px touch target and no employee delete controls exist', async ({ page }) => {
  await mountImportMock(page, () => ({ status: 200, body: successOutcome() }));
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto('/employees/import');
  await expect(page.getByRole('heading', { name: 'Import employees' })).toBeVisible();
  await chooseFakeWorkbook(page);

  for (const name of ['Import file', 'Remove selected file', 'Clear status']) {
    const button = page.getByRole('button', { name, exact: true });
    await expect(button).toBeVisible();
    const box = await button.boundingBox();
    expect(box, `${name} has a bounding box`).not.toBeNull();
    expect(box!.height, `${name} touch target height`).toBeGreaterThanOrEqual(44);
  }

  await expect(
    page.getByRole('button', { name: /delete|clear employees|clear current list|delete uploaded|undo import/i }),
  ).toHaveCount(0);
});
