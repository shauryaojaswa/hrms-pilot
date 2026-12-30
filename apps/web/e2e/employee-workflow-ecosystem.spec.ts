import { test, expect, type Page } from '@playwright/test';
import AxeBuilder from '@axe-core/playwright';

/**
 * THE EMPLOYEE WORKFLOW ECOSYSTEM (mocked API, deterministic).
 *
 * Covers the product-owner changes:
 *   - the four employee tabs in order: Overview | Salary | Offer Letter | Documents;
 *     no TDS / Onboarding / Loans tabs; /onboarding redirects to /documents.
 *   - Bank accounts moved off Overview onto Documents.
 *   - ONE unified Employee details card (Email + Phone number included) with
 *     each logical field once, plus genuine custom fields only.
 *   - /employees has no Annual CTC column/cell (desktop or mobile), Compact
 *     view changes spacing on desktop AND mobile, and no employee delete UI.
 *   - the Offer Letter workspace: real lifecycle, list, preview, authenticated
 *     download, tamper-evident verification, acceptance details, generate &
 *     release flow, server error passthrough and the RBAC notice.
 *   - axe-core zero violations and zero horizontal overflow at 390px on
 *     /employees, Overview, Documents and Offer Letter.
 */

const EMP_ID = '11111111-1111-4111-8111-111111111111';
const TENANT_ID = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const USER_ID = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const ENTITY_ID = 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee';
const LOC_ID = '22222222-2222-4222-8222-222222222221';
const DEPT_ID = '33333333-3333-4333-8333-333333333331';
const DESIG_ID = '44444444-4444-4444-8444-444444444441';
const SV_ID = '55555555-5555-4555-8555-555555555551';
const LETTER_1 = '66666666-6666-4666-8666-666666666661';
const LETTER_NEW = '77777777-7777-4777-8777-777777777771';
const LETTER_1_NUMBER = 'OFF-20261230-AAAA1111';
const LETTER_NEW_NUMBER = 'OFF-20261230-NEW00001';
const LETTER_1_FILE = `offer-letter-${LETTER_1_NUMBER}.pdf`;
const FULL_ROLES = ['hr.view', 'hr.write', 'payroll.view'];

const CORS_HEADERS: Record<string, string> = {
  'access-control-allow-origin': '*',
  'access-control-allow-methods': 'GET,POST,PATCH,DELETE,OPTIONS',
  'access-control-allow-headers':
    'content-type, x-tenant-id, x-user-id, x-roles, x-operator-sub, idempotency-key',
  'access-control-expose-headers': 'content-disposition',
};

type AnyRecord = Record<string, any>;

interface World {
  roles: string[];
  salaryVersions: AnyRecord[];
  letters: AnyRecord[];
  acceptances: Record<string, AnyRecord[]>;
  bankAccounts: AnyRecord[];
  employee: AnyRecord;
  requests: string[];
  downloads: string[];
  patches: AnyRecord[];
}

function fieldDefinition(over: AnyRecord): AnyRecord {
  return {
    id: over.fieldKey,
    fieldKey: over.fieldKey,
    label: over.label,
    section: over.section ?? 'CUSTOM',
    dataType: over.dataType ?? 'TEXT',
    isSystem: over.isSystem ?? false,
    requiredToSave: false,
    requiredForPayroll: false,
    options: [],
    defaultValue: null,
    helpText: null,
    sortOrder: over.sortOrder ?? '100',
    showInList: false,
    showInExport: true,
    active: over.active ?? true,
  };
}

const FIELD_DEFINITIONS: AnyRecord[] = [
  fieldDefinition({ fieldKey: 'full_name', label: 'Full name', section: 'PERSONAL', isSystem: true }),
  fieldDefinition({ fieldKey: 'employee_code', label: 'Employee code', section: 'EMPLOYMENT', isSystem: true }),
  fieldDefinition({ fieldKey: 'date_of_birth', label: 'Date of birth', section: 'PERSONAL', dataType: 'DATE', isSystem: true }),
  fieldDefinition({ fieldKey: 'gender', label: 'Gender', section: 'PERSONAL', isSystem: true }),
  fieldDefinition({ fieldKey: 'location_id', label: 'Work location', section: 'EMPLOYMENT', isSystem: true }),
  fieldDefinition({ fieldKey: 'email', label: 'Email', section: 'PERSONAL', dataType: 'EMAIL', isSystem: true }),
  fieldDefinition({ fieldKey: 'mobile', label: 'Mobile', section: 'PERSONAL', dataType: 'PHONE', isSystem: true }),
  fieldDefinition({ fieldKey: 'date_of_joining', label: 'Date of joining', section: 'EMPLOYMENT', dataType: 'DATE', isSystem: true }),
  fieldDefinition({ fieldKey: 'father_name', label: "Father's name", section: 'PERSONAL', isSystem: true }),
  fieldDefinition({ fieldKey: 'employment_type', label: 'Employment type', section: 'EMPLOYMENT', isSystem: true }),
  fieldDefinition({ fieldKey: 'address', label: 'Address', section: 'ADDRESS', dataType: 'ADDRESS', isSystem: true }),
  fieldDefinition({ fieldKey: 'pan', label: 'PAN', section: 'IDENTITY', isSystem: true }),
  fieldDefinition({ fieldKey: 'uan', label: 'UAN', section: 'IDENTITY', isSystem: true }),
  fieldDefinition({ fieldKey: 'esic_ip_number', label: 'ESIC number', section: 'IDENTITY', isSystem: true }),
  fieldDefinition({ fieldKey: 'aadhaar_ref', label: 'Aadhaar', section: 'IDENTITY', isSystem: true }),
  fieldDefinition({ fieldKey: 'pf_account_number', label: 'PF account number', section: 'IDENTITY', isSystem: true }),
  // Genuine custom fields
  fieldDefinition({ fieldKey: 'shirt_size', label: 'Shirt size', section: 'CUSTOM', sortOrder: '200' }),
  fieldDefinition({ fieldKey: 'outlet_name', label: 'Outlet name', section: 'CUSTOM', sortOrder: '210' }),
  // Mirrors of standard columns: these must NOT repeat on the detail page
  fieldDefinition({ fieldKey: 'work_location', label: 'Work location', section: 'EMPLOYMENT', sortOrder: '220' }),
  fieldDefinition({ fieldKey: 'full_name_copy', label: 'Full Name', section: 'PERSONAL', sortOrder: '230' }),
];

const CONTENT = (letterNumber: string) => ({
  kind: 'OFFER',
  letterNumber,
  issuedOn: '2026-12-30',
  company: {
    name: 'Acme Industries Pvt Ltd',
    addressLines: ['1 Industrial Road', 'Mumbai 400001'],
    gstin: '27AAAAA0000A1Z5',
    pan: 'AAAAA0000A',
  },
  employee: {
    employeeCode: 'EMP-001',
    fullName: 'Asha Sharma',
    designation: 'Senior Engineer',
    department: 'Engineering',
    location: 'Mumbai HQ',
    dateOfJoining: '2024-06-01',
  },
  salary: {
    versionId: SV_ID,
    structureName: 'Standard Structure',
    validFrom: '2026-01-01',
    annualCtcPaise: '2400000',
    monthly: [
      { code: 'BASIC', label: 'Basic Salary', kind: 'EARNING', amountPaise: '120000' },
      { code: 'HRA', label: 'House Rent Allowance', kind: 'EARNING', amountPaise: '60000' },
      { code: 'PF_EMPLOYER', label: 'Provident Fund (Employer)', kind: 'EMPLOYER', amountPaise: '36000' },
    ],
  },
  terms: [
    'Your compensation is the one stated above, taken from your salary version effective on the date of this letter.',
    'Statutory contributions and deductions are computed on the actual wages of each pay period.',
  ],
});

function makeLetter(over: AnyRecord = {}): AnyRecord {
  const letterNumber = over.letterNumber ?? LETTER_1_NUMBER;
  return {
    id: LETTER_1,
    tenantId: TENANT_ID,
    employeeId: EMP_ID,
    kind: 'OFFER',
    letterNumber,
    salaryVersionId: SV_ID,
    content: CONTENT(letterNumber),
    contentSha256: 'a'.repeat(64),
    renderSha256: 'b'.repeat(64),
    objectKey: `letters/${TENANT_ID}/${EMP_ID}/${LETTER_1}.pdf`,
    fileName: `offer-letter-${letterNumber}.pdf`,
    sizeBytes: '48211',
    status: 'GENERATED',
    signatureMethod: 'sha256',
    signatureDigest: 'c'.repeat(64),
    signatureSignerId: USER_ID,
    signatureSignerRole: 'hr.write',
    signatureSignedAt: '2026-12-30T09:00:00.000Z',
    signatureLabel: 'Electronically signed - tamper-evident record',
    signatureDisclaimer:
      'This is a tamper-evident digest of the document content, not a signature in the sense of the Information Technology Act, 2000.',
    providerId: null,
    providerRef: null,
    generatedBy: USER_ID,
    generatedAt: '2026-12-30T09:00:00.000Z',
    acceptedAt: null,
    ...over,
  };
}

function newWorld(over: Partial<World> = {}): World {
  return {
    roles: FULL_ROLES,
    salaryVersions: [{ id: SV_ID, ctcPaise: '2400000', validFrom: '2026-01-01', validTo: null }],
    letters: [makeLetter()],
    acceptances: {
      [LETTER_1]: [
        {
          id: 'acc-1',
          letterId: LETTER_1,
          employeeId: EMP_ID,
          actorUserId: USER_ID,
          signerName: 'Asha Sharma',
          letterSha256: 'b'.repeat(64),
          acceptedAt: '2026-12-31T09:00:00.000Z',
          requestId: null,
          label: 'Electronic acceptance - not a digital signature',
        },
      ],
    },
    bankAccounts: [
      {
        id: 'ba-1',
        accountHolder: 'Asha Sharma',
        accountNumberMasked: '****9012',
        ifsc: 'HDFC0001234',
        bankName: 'HDFC Bank',
        isPrimary: true,
        status: 'ACTIVE',
      },
    ],
    employee: {
      id: EMP_ID,
      employeeCode: 'EMP-001',
      fullName: 'Asha Sharma',
      email: 'asha@example.com',
      mobile: '+91 98765 43210',
      dateOfBirth: '1992-04-12',
      gender: 'FEMALE',
      dateOfJoining: '2024-06-01',
      dateOfExit: undefined,
      noticePeriodDays: 30,
      status: 'ACTIVE',
      locationId: LOC_ID,
      departmentId: DEPT_ID,
      designationId: DESIG_ID,
      fatherName: 'Rakesh Sharma',
      employmentType: 'REGULAR',
      pan: 'ABCDE1234F',
      address: {
        present: { line1: '12 Main Street', city: 'Mumbai', state: 'MH', pincode: '400001' },
      },
      customFields: {
        shirt_size: 'M',
        outlet_name: 'Main Road',
        work_location: 'Pune',
        full_name_copy: 'Asha Duplicate',
      },
      statutoryFlags: {
        pf: true,
        pfEps: true,
        pfWageBasis: 'CEILING',
        esi: false,
        gratuityEligible: true,
      },
    },
    requests: [],
    downloads: [],
    patches: [],
    ...over,
  };
}

const CHECKLIST = {
  employeeId: EMP_ID,
  requirements: [
    { documentType: 'AADHAAR', label: 'Aadhaar', required: true },
    { documentType: 'PAN', label: 'PAN', required: true },
    { documentType: 'BANK_PROOF', label: 'Bank proof', required: false },
  ],
  documents: [
    {
      documentType: 'AADHAAR',
      status: 'UPLOADED',
      verificationStatus: 'NOT_VERIFIED',
      formatCheck: 'WELL_FORMED',
      providerId: null,
      verifiedAt: null,
      identifierMasked: 'XXXX-1234',
      uploadedAt: '2026-12-01T10:00:00.000Z',
    },
  ],
  gates: {
    presence: { requiredCount: 2, presentCount: 1, missing: ['PAN'], complete: false },
    verification: { state: 'NOT_VERIFIED', providerId: null, verifiedAt: null, available: false },
    processing: {
      allowed: false,
      basis: 'DOCUMENTS_MISSING',
      identityVerified: false,
      reason: 'Missing required document(s): PAN.',
    },
  },
  override: null,
  overrideRequests: [],
};

const DOCUMENTS = {
  items: [
    {
      id: 'doc-1',
      documentType: 'AADHAAR',
      status: 'UPLOADED',
      verificationStatus: 'NOT_VERIFIED',
      formatCheck: 'WELL_FORMED',
      providerId: null,
      verifiedAt: null,
      identifierMasked: 'XXXX-1234',
      uploadedAt: '2026-12-01T10:00:00.000Z',
      fileName: 'aadhaar.pdf',
    },
  ],
};

const ACCOUNT = {
  employeeId: EMP_ID,
  boundUserId: null,
  boundEmail: null,
  boundAt: null,
  invites: [],
  outstanding: 0,
};

const LIST_EMPLOYEES = [
  {
    id: EMP_ID,
    employeeCode: 'EMP-001',
    fullName: 'Asha Sharma',
    dateOfJoining: '2024-06-01',
    status: 'ACTIVE',
    locationId: LOC_ID,
    ctcPaise: '2400000',
  },
  {
    id: 'aaaaaaaa-0000-4000-8000-000000000002',
    employeeCode: 'EMP-002',
    fullName: 'Ravi Kumar',
    dateOfJoining: '2025-02-10',
    status: 'ACTIVE',
    locationId: LOC_ID,
    ctcPaise: '1800000',
  },
  {
    id: 'aaaaaaaa-0000-4000-8000-000000000003',
    employeeCode: 'EMP-003',
    fullName: 'Meera Nair',
    dateOfJoining: null,
    status: 'DRAFT',
    locationId: LOC_ID,
  },
];

function employeeRecord(world: World): AnyRecord {
  return { ...world.employee, bankAccounts: world.bankAccounts };
}

async function installMocks(page: Page, world: World): Promise<void> {
  await page.route('**/v1/**', async (route) => {
    const request = route.request();
    const method = request.method();
    const url = new URL(request.url());
    const path = url.pathname;

    if (method === 'OPTIONS') {
      return route.fulfill({ status: 204, headers: CORS_HEADERS });
    }

    world.requests.push(`${method} ${path}${url.search}`);

    const json = (status: number, body: unknown) =>
      route.fulfill({
        status,
        contentType: 'application/json',
        headers: { ...CORS_HEADERS, 'content-type': 'application/json' },
        body: JSON.stringify(body),
      });

    if (method === 'GET' && path === '/v1/branding') {
      return json(200, { tenantName: 'Acme Industries', logo: null });
    }
    if (method === 'GET' && path === '/v1/auth/tenants') {
      return json(200, {
        current: TENANT_ID,
        operator: false,
        tenants: [
          {
            tenantId: TENANT_ID,
            tenantName: 'Acme Industries',
            roles: world.roles,
            userId: USER_ID,
            headcount: 3,
            lastRunStatus: null,
            lastRunAt: null,
            createdAt: null,
            current: true,
          },
        ],
      });
    }
    if (method === 'GET' && path === '/v1/work-locations') {
      return json(200, {
        items: [{ id: LOC_ID, entityId: ENTITY_ID, name: 'Mumbai HQ', stateCode: 'MH' }],
      });
    }
    if (method === 'GET' && path === '/v1/departments') {
      return json(200, { items: [{ id: DEPT_ID, name: 'Engineering' }] });
    }
    if (method === 'GET' && path === '/v1/designations') {
      return json(200, { items: [{ id: DESIG_ID, name: 'Senior Engineer' }] });
    }
    if (method === 'GET' && path === '/v1/employee-fields') {
      return json(200, { items: FIELD_DEFINITIONS });
    }
    if (method === 'GET' && path === '/v1/employees') {
      if (url.searchParams.get('status') === 'DRAFT' && url.searchParams.get('pageSize') === '1') {
        return json(200, { items: [], total: 1, page: 1, pageSize: 1 });
      }
      return json(200, {
        items: LIST_EMPLOYEES,
        total: LIST_EMPLOYEES.length,
        page: 1,
        pageSize: 20,
      });
    }
    if (path === `/v1/employees/${EMP_ID}` && method === 'GET') {
      return json(200, employeeRecord(world));
    }
    if (path === `/v1/employees/${EMP_ID}` && method === 'PATCH') {
      const body = (request.postDataJSON() ?? {}) as AnyRecord;
      world.patches.push(body);
      if (body.email !== undefined) world.employee.email = body.email ?? undefined;
      if (body.mobile !== undefined) world.employee.mobile = body.mobile ?? undefined;
      if (body.fullName !== undefined) world.employee.fullName = body.fullName;
      return json(200, employeeRecord(world));
    }
    if (method === 'POST' && path === `/v1/employees/${EMP_ID}/bank-accounts`) {
      const body = (request.postDataJSON() ?? {}) as AnyRecord;
      const account = {
        id: `ba-${world.bankAccounts.length + 1}`,
        accountHolder: body.accountHolder,
        accountNumberMasked: `****${String(body.accountNumber ?? '').slice(-4)}`,
        ifsc: body.ifsc,
        bankName: body.bankName ?? undefined,
        isPrimary: world.bankAccounts.length === 0,
        status: 'ACTIVE',
      };
      world.bankAccounts.push(account);
      return json(201, account);
    }
    if (method === 'GET' && path === `/v1/employees/${EMP_ID}/onboarding`) {
      return json(200, CHECKLIST);
    }
    if (method === 'GET' && path === `/v1/employees/${EMP_ID}/documents`) {
      return json(200, DOCUMENTS);
    }
    if (method === 'GET' && path === `/v1/employees/${EMP_ID}/account`) {
      return json(200, ACCOUNT);
    }
    if (method === 'GET' && path === `/v1/employees/${EMP_ID}/onboarding/overrides`) {
      return json(200, { items: [] });
    }
    if (method === 'GET' && path === '/v1/onboarding/preflight') {
      return json(200, { summary: {}, findings: [] });
    }
    if (method === 'GET' && path === `/v1/employees/${EMP_ID}/salary-versions`) {
      return json(200, { items: world.salaryVersions });
    }
    if (method === 'GET' && path === `/v1/employees/${EMP_ID}/letters`) {
      return json(200, { items: world.letters.map((letter) => ({ ...letter, content: null })) });
    }
    if (method === 'POST' && path === `/v1/employees/${EMP_ID}/letters`) {
      if (!world.salaryVersions.some((version) => !version.validTo)) {
        return json(400, {
          statusCode: 400,
          error: 'Bad Request',
          message:
            "this employee has no salary version in force: an offer states the employer's actual compensation, and there is none to state",
        });
      }
      const created = makeLetter({
        id: LETTER_NEW,
        letterNumber: LETTER_NEW_NUMBER,
        content: CONTENT(LETTER_NEW_NUMBER),
        generatedAt: '2026-12-30T12:00:00.000Z',
        signatureSignedAt: '2026-12-30T12:00:00.000Z',
        objectKey: `letters/${TENANT_ID}/${EMP_ID}/${LETTER_NEW}.pdf`,
        fileName: `offer-letter-${LETTER_NEW_NUMBER}.pdf`,
        acceptedAt: null,
        status: 'GENERATED',
      });
      world.letters.unshift(created);
      return json(201, created);
    }

    const letterMatch = /^\/v1\/letters\/([^/]+)(?:\/(download|verification|acceptances))?$/.exec(
      path,
    );
    if (letterMatch) {
      const letterId = decodeURIComponent(letterMatch[1]!);
      const action = letterMatch[2];
      const found = world.letters.find((letter) => letter.id === letterId);
      if (!found) return json(404, { statusCode: 404, message: 'letter not found' });
      if (!action && method === 'GET') {
        return json(200, found);
      }
      if (action === 'download' && method === 'GET') {
        world.downloads.push(letterId);
        return route.fulfill({
          status: 200,
          headers: {
            ...CORS_HEADERS,
            'content-type': 'application/pdf',
            'content-disposition': `attachment; filename="${found.fileName}"`,
            'cache-control': 'no-store',
            'x-content-type-options': 'nosniff',
            'x-hrms-signature': 'tamper-evident record',
          },
          body: Buffer.from('%PDF-1.4 mock offer letter'),
        });
      }
      if (action === 'verification' && method === 'GET') {
        return json(200, {
          letterId: found.id,
          letterNumber: found.letterNumber,
          ok: true,
          contentValid: true,
          signatureValid: true,
          renderValid: true,
          checks: {
            content: 'the digest of the stored content matches the stored content digest',
            signature: 'the signature describes the content, the signer and the moment',
            render: 'rendering the content again produces the stored bytes',
          },
          signature: {
            method: found.signatureMethod,
            label: found.signatureLabel,
            disclaimer: found.signatureDisclaimer,
            digest: found.signatureDigest,
            contentSha256: found.contentSha256,
            signerId: found.signatureSignerId,
            signerRole: found.signatureSignerRole,
            signedAt: found.signatureSignedAt,
          },
          statement:
            'This letter carries a tamper-evident record of its content. It is not a digital signature ' +
            'under the Information Technology Act, 2000, and no licensed signing provider took part in it.',
        });
      }
      if (action === 'acceptances' && method === 'GET') {
        return json(200, { items: world.acceptances[letterId] ?? [] });
      }
    }

    return json(404, {
      statusCode: 404,
      error: 'Not Found',
      message: `unmocked ${method} ${path}`,
    });
  });
}

async function signIn(page: Page, roles: string[] = FULL_ROLES): Promise<void> {
  await page.addInitScript(
    ({ tenantId, userId, roleList }) => {
      window.localStorage.setItem('hrms.dev.tenantId', tenantId);
      window.localStorage.setItem('hrms.dev.userId', userId);
      window.localStorage.setItem('hrms.dev.roles', roleList);
      window.localStorage.removeItem('hrms.dev.operatorSub');
    },
    { tenantId: TENANT_ID, userId: USER_ID, roleList: roles.join(',') },
  );
}

/**
 * A pre-existing, app-shell-only hydration flake in this production build:
 * React occasionally logs recoverable error #418 while hydrating the signed-in
 * shell. It reproduces on untouched routes (/attendance, /setup, /employees/new)
 * with no page code from this feature, and React regenerates the tree so the
 * page stays functional. We ignore ONLY that message; every other console
 * error, page error and HTTP >= 400 response fails the journey.
 */
const PRE_EXISTING_SHELL_HYDRATION = /Minified React error #418/;

function trackConsole(page: Page): string[] {
  const errors: string[] = [];
  page.on('console', (message) => {
    if (message.type() === 'error' && !PRE_EXISTING_SHELL_HYDRATION.test(message.text())) {
      errors.push(message.text());
    }
  });
  page.on('pageerror', (error) => {
    if (!PRE_EXISTING_SHELL_HYDRATION.test(String(error))) errors.push(String(error));
  });
  page.on('response', (response) => {
    if (response.status() >= 400) errors.push(`HTTP ${response.status()} ${response.url()}`);
  });
  return errors;
}

async function expectNoAxeViolations(page: Page, label: string): Promise<void> {
  const results = await new AxeBuilder({ page }).analyze();
  const findings = results.violations.map(
    (violation) =>
      `${label}: ${violation.id} [${violation.impact}] ${violation.help} :: ${violation.nodes
        .map(
          (node) =>
            `${node.target.join(' ')} (${node.failureSummary ?? ''}) HTML=${String(node.html).slice(0, 1200)}`,
        )
        .join(' | ')}`,
  );
  expect(findings, findings.join('\n')).toEqual([]);
}

async function overflowAt390(page: Page): Promise<number> {
  await page.setViewportSize({ width: 390, height: 844 });
  return page.evaluate(() => {
    const doc = document.documentElement;
    return doc.scrollWidth - doc.clientWidth;
  });
}

test('employee tabs: exact four tabs in order; /onboarding redirects to Documents with the Documents tab active', async ({
  page,
}) => {
  const consoleErrors = trackConsole(page);
  const world = newWorld();
  await signIn(page);
  await installMocks(page, world);

  await page.goto(`/employees/${EMP_ID}`);
  await expect(page.getByRole('heading', { name: 'Employee details' })).toBeVisible();

  const tabNav = page.locator('nav[aria-label="Employee sections"]');
  await expect(tabNav).toHaveCount(1);
  await expect(tabNav.locator('a')).toHaveText([
    'Overview',
    'Salary',
    'Offer Letter',
    'Documents',
  ]);
  await expect(tabNav.getByRole('link', { name: 'Overview', exact: true })).toHaveAttribute(
    'aria-current',
    'page',
  );
  for (const removed of ['TDS', 'Onboarding', 'Loans']) {
    await expect(page.getByRole('link', { name: removed, exact: true })).toHaveCount(0);
  }
  await expect(tabNav).not.toContainText('TDS');
  await expect(tabNav).not.toContainText('Onboarding');
  await expect(tabNav).not.toContainText('Loans');

  // Legacy /onboarding URL redirects to the merged Documents tab.
  await page.goto(`/employees/${EMP_ID}/onboarding`);
  await expect(page).toHaveURL(new RegExp(`/employees/${EMP_ID}/documents$`));
  await expect(page.getByRole('heading', { level: 1 })).toHaveCount(1);
  await expect(page.getByRole('heading', { level: 1 })).toHaveText('Documents');
  await expect(page.locator('nav[aria-label="Employee sections"]')).toHaveCount(1);
  await expect(tabNav.getByRole('link', { name: 'Documents', exact: true })).toHaveAttribute(
    'aria-current',
    'page',
  );
  await expect(tabNav.locator('a')).toHaveText([
    'Overview',
    'Salary',
    'Offer Letter',
    'Documents',
  ]);
  await expect(page.getByRole('heading', { name: 'Onboarding checklist' })).toBeVisible();

  expect(consoleErrors).toEqual([]);
});

test('overview: unified details card once with Email + Phone; bank accounts live on Documents; custom fields preserved', async ({
  page,
}) => {
  const consoleErrors = trackConsole(page);
  const world = newWorld();
  await signIn(page);
  await installMocks(page, world);

  await page.goto(`/employees/${EMP_ID}`);
  await expect(page.getByRole('heading', { name: 'Employee details' })).toBeVisible();

  // No bank accounts UI on Overview.
  await expect(page.getByRole('heading', { name: 'Bank accounts' })).toHaveCount(0);
  await expect(page.getByRole('button', { name: 'Add account' })).toHaveCount(0);
  await expect(page.getByText('****9012')).toHaveCount(0);
  await expect(page.getByText(/salary payment accounts live here/i)).toHaveCount(0);

  // Every logical field appears exactly once as a label.
  for (const label of [
    'Full name',
    'Employee code',
    'Status',
    'Email',
    'Phone number',
    'Gender',
    'Date of birth',
    'Date of joining',
    'Date of exit',
    'Notice period',
    'Location',
    'Department',
    'Designation',
  ]) {
    await expect(page.getByText(label, { exact: true }), label).toHaveCount(1);
  }
  await expect(page.getByText('Work location', { exact: true })).toHaveCount(0);

  // Values.
  await expect(page.getByText('asha@example.com', { exact: true })).toBeVisible();
  await expect(page.getByText('+91 98765 43210', { exact: true })).toBeVisible();
  await expect(page.getByText('Mumbai HQ', { exact: true })).toBeVisible();
  await expect(page.getByText('Engineering', { exact: true })).toBeVisible();
  await expect(page.getByText('Senior Engineer', { exact: true })).toBeVisible();
  await expect(page.getByText('30 days', { exact: true })).toBeVisible();

  // Genuine custom fields preserved, mirrors of standard columns suppressed.
  await expect(page.getByRole('heading', { name: 'Additional company fields' })).toBeVisible();
  await expect(page.getByText('Shirt size', { exact: true })).toBeVisible();
  await expect(page.getByText('Main Road', { exact: true })).toBeVisible();
  await expect(page.getByText('Pune', { exact: true })).toHaveCount(0);
  await expect(page.getByText('Asha Duplicate', { exact: true })).toHaveCount(0);

  // No employee delete control anywhere.
  await expect(page.getByRole('button', { name: /delete/i })).toHaveCount(0);
  await expect(page.getByText(/delete employee/i)).toHaveCount(0);

  // Edit form carries Email + Phone number, validates email on the client and
  // sends email/mobile on PATCH.
  await page.getByRole('button', { name: 'Edit', exact: true }).click();
  const emailInput = page.getByLabel('Email', { exact: true });
  const phoneInput = page.getByLabel('Phone number', { exact: true });
  await expect(emailInput).toHaveValue('asha@example.com');
  await expect(phoneInput).toHaveValue('+91 98765 43210');
  await emailInput.fill('not-an-email');
  await page.getByRole('button', { name: 'Save changes' }).click();
  await expect(page.getByText('Enter a valid email address.')).toBeVisible();
  expect(world.patches).toHaveLength(0);
  await emailInput.fill('asha.new@example.com');
  await phoneInput.fill('+91 90000 00001');
  await page.getByRole('button', { name: 'Save changes' }).click();
  await expect(page.getByText('asha.new@example.com', { exact: true })).toBeVisible();
  await expect(page.getByText('+91 90000 00001', { exact: true })).toBeVisible();
  expect(world.patches.at(-1)).toMatchObject({
    email: 'asha.new@example.com',
    mobile: '+91 90000 00001',
  });

  // Documents tab: bank accounts card present and working, checklist + offer
  // letter link present, no duplicate generate card.
  await page.getByRole('link', { name: 'Documents', exact: true }).click();
  await expect(page).toHaveURL(new RegExp(`/employees/${EMP_ID}/documents$`));
  await expect(page.getByRole('heading', { name: 'Bank accounts' })).toBeVisible();
  await expect(page.getByText(/salary payment accounts live here/i)).toBeVisible();
  await expect(page.getByText('****9012', { exact: true })).toBeVisible();
  await expect(page.getByText('123456789012', { exact: true })).toHaveCount(0);
  await expect(page.getByRole('heading', { name: 'Onboarding checklist' })).toBeVisible();
  const offerLink = page.getByRole('link', { name: 'Open Offer Letter tab' });
  await expect(offerLink).toBeVisible();
  await expect(offerLink).toHaveAttribute('href', `/employees/${EMP_ID}/offer-letter`);
  await expect(page.getByText('No administrator screen for letters yet.')).toHaveCount(0);
  await expect(page.getByRole('button', { name: /generate the offer letter/i })).toHaveCount(0);

  await page.getByRole('button', { name: 'Add account' }).first().click();
  const dialog = page.getByRole('dialog');
  await expect(dialog).toBeVisible();
  await dialog.getByLabel('Account holder').fill('Asha Sharma');
  await dialog.getByLabel('Account number').fill('123456789099');
  await dialog.getByLabel('IFSC').fill('HDFC0001234');
  await dialog.getByRole('button', { name: 'Save account' }).click();
  await expect(dialog).toBeHidden();
  await expect(page.getByText('****9099', { exact: true })).toBeVisible();
  await expect(page.getByText('123456789099', { exact: true })).toHaveCount(0);

  expect(consoleErrors).toEqual([]);
});

test('offer letter: real lifecycle, preview, authenticated download, verification and acceptance details', async ({
  page,
}) => {
  const consoleErrors = trackConsole(page);
  const world = newWorld();
  await signIn(page);
  await installMocks(page, world);

  await page.goto(`/employees/${EMP_ID}/offer-letter`);
  await expect(page.getByRole('heading', { level: 1, name: 'Offer Letter' })).toBeVisible();
  await expect(page.getByRole('link', { name: 'Offer Letter', exact: true })).toHaveAttribute(
    'aria-current',
    'page',
  );

  // Lifecycle: grounded only in real data; no fabricated stages.
  const lifecycle = page.locator('div.card', {
    has: page.getByRole('heading', { name: 'Offer letter lifecycle' }),
  });
  await expect(lifecycle).toContainText('Salary version in force');
  await expect(lifecycle).toContainText('Offer letter generated');
  await expect(lifecycle).toContainText('Available in employee portal');
  await expect(lifecycle).toContainText('Employee acceptance');
  await expect(lifecycle).toContainText('Waiting');
  await expect(lifecycle).not.toContainText(/email delivered|email sent/i);

  // The issued letter is listed with its real status.
  await expect(page.getByText(LETTER_1_NUMBER).first()).toBeVisible();
  await expect(page.getByText('Generated - waiting for acceptance').first()).toBeVisible();
  await expect(page.getByText('Tamper-evident record', { exact: true }).first()).toBeVisible();
  await expect(page.getByText(LETTER_1_FILE).first()).toBeVisible();
  await expect(page.getByText(/digitally signed/i)).toHaveCount(0);

  // Preview fetches the detail endpoint (the list has content: null).
  await page.getByRole('button', { name: `Preview ${LETTER_1_NUMBER}` }).click();
  const previewDialog = page.getByRole('dialog');
  await expect(previewDialog.getByRole('heading', { name: 'Offer letter preview' })).toBeVisible();
  await expect(previewDialog.getByText('Acme Industries Pvt Ltd')).toBeVisible();
  await expect(previewDialog.getByText('Basic Salary')).toBeVisible();
  await expect(previewDialog.getByText('₹24,000.00').first()).toBeVisible();
  await expect(previewDialog.getByText('not a signature in the sense of the Information Technology Act')).toBeVisible();
  expect(world.requests).toContain(`GET /v1/letters/${LETTER_1}`);
  await previewDialog.getByRole('button', { name: 'Close', exact: true }).click();
  await expect(previewDialog).toBeHidden();

  // Download goes through the authenticated API client (api.download + blob).
  const downloadPromise = page.waitForEvent('download');
  await page.getByRole('button', { name: `Download PDF for ${LETTER_1_NUMBER}` }).click();
  const download = await downloadPromise;
  expect(download.suggestedFilename()).toBe(LETTER_1_FILE);
  expect(world.downloads).toContain(LETTER_1);
  await expect(page.getByText(`Saved ${LETTER_1_FILE}.`)).toBeVisible();

  // Verify integrity: per-check result and honest tamper-evident statement.
  await page.getByRole('button', { name: `Verify integrity of ${LETTER_1_NUMBER}` }).click();
  const verification = page.getByRole('region', {
    name: `Verification result for ${LETTER_1_NUMBER}`,
  });
  await expect(verification).toBeVisible();
  await expect(verification).toContainText('Verified - matches the stored record');
  await expect(verification).toContainText('Pass · Content digest');
  await expect(verification).toContainText('Pass · Record digest');
  await expect(verification).toContainText('Pass · Rendered bytes');
  await expect(verification).toContainText(
    'not a digital signature under the Information Technology Act',
  );
  await expect(page.getByText(/digitally signed/i)).toHaveCount(0);

  // Acceptance details: real acceptance rows from the API.
  const acceptanceButton = page.getByRole('button', {
    name: `Acceptance details for ${LETTER_1_NUMBER}`,
  });
  await acceptanceButton.click();
  const acceptances = page.getByRole('region', { name: `Acceptances for ${LETTER_1_NUMBER}` });
  await expect(acceptances).toBeVisible();
  await expect(acceptances).toContainText('Accepted by Asha Sharma');
  await expect(acceptances).toContainText('Electronic acceptance - not a digital signature');
  await expect(acceptances).toContainText('Letter digest bbbbbbbbbbbb…');
  await expect(acceptanceButton).toHaveAttribute('aria-expanded', 'true');
  await acceptanceButton.click();
  await expect(acceptanceButton).toHaveAttribute('aria-expanded', 'false');
  await expect(acceptances).toBeHidden();

  // Key action touch targets are at least 44px tall.
  for (const name of [
    'Re-issue offer letter',
    `Download PDF for ${LETTER_1_NUMBER}`,
    `Verify integrity of ${LETTER_1_NUMBER}`,
    `Acceptance details for ${LETTER_1_NUMBER}`,
    `Preview ${LETTER_1_NUMBER}`,
  ]) {
    const box = await page.getByRole('button', { name }).boundingBox();
    expect(box?.height ?? 0, name).toBeGreaterThanOrEqual(44);
  }

  expect(consoleErrors).toEqual([]);
});

test('offer letter: generate & release to employee portal (truthful, no email claim)', async ({
  page,
  context,
}) => {
  const consoleErrors = trackConsole(page);
  const world = newWorld({ letters: [], acceptances: {} });
  await signIn(page);
  await installMocks(page, world);
  await context.grantPermissions(['clipboard-read', 'clipboard-write']);

  await page.goto(`/employees/${EMP_ID}/offer-letter`);
  await expect(page.getByRole('heading', { level: 1, name: 'Offer Letter' })).toBeVisible();
  await expect(page.getByRole('heading', { name: 'No offer letter yet' })).toBeVisible();
  await expect(page.getByText('Not generated yet.').first()).toBeVisible();

  await page.getByRole('button', { name: 'Generate offer letter' }).first().click();
  const dialog = page.getByRole('dialog');
  await expect(dialog.getByRole('heading', { name: 'Generate offer letter' })).toBeVisible();
  await expect(dialog).toContainText('salary version currently in force');
  await expect(dialog).toContainText('No email is sent');
  await expect(dialog).toContainText('tamper-evident record');
  await expect(dialog).toContainText('permanent record');

  await dialog.getByRole('button', { name: 'Generate & release to employee portal' }).click();
  await expect(dialog).toBeHidden();

  // Success confirmation: released to the portal, not emailed.
  await expect(
    page.getByText('Offer letter generated and released to the employee portal').first(),
  ).toBeVisible();
  await expect(page.getByText(LETTER_NEW_NUMBER).first()).toBeVisible();
  await expect(page.getByText('Generated - waiting for acceptance').first()).toBeVisible();
  expect(world.requests).toContain(`POST /v1/employees/${EMP_ID}/letters`);
  expect(world.requests.some((request) => /email|notify|send/i.test(request))).toBe(false);

  // The portal link is the real self-service letters route, copyable.
  const portalInput = page.getByLabel('Employee portal link');
  await expect(portalInput).toHaveValue(/\/self\/letters$/);
  await page.getByRole('button', { name: 'Copy employee portal link' }).click();
  await expect(page.getByText('Link copied.')).toBeVisible();
  const copied = await page.evaluate(() => navigator.clipboard.readText());
  const origin = await page.evaluate(() => window.location.origin);
  expect(copied).toBe(`${origin}/self/letters`);

  // Newest letter is waiting for acceptance; its acceptance list is empty.
  await page.getByRole('button', { name: `Acceptance details for ${LETTER_NEW_NUMBER}` }).click();
  const acceptances = page.getByRole('region', { name: `Acceptances for ${LETTER_NEW_NUMBER}` });
  await expect(acceptances).toBeVisible();
  await expect(acceptances).toContainText('No acceptance recorded yet.');

  // Re-issue dialog.
  await page.getByRole('button', { name: 'Re-issue offer letter' }).click();
  await expect(
    page.getByRole('dialog').getByRole('heading', { name: 'Re-issue offer letter' }),
  ).toBeVisible();
  await expect(
    page.getByRole('dialog').getByRole('button', { name: 'Re-issue & release to employee portal' }),
  ).toBeVisible();
  await page.getByRole('dialog').getByRole('button', { name: 'Cancel' }).click();
  await expect(page.getByRole('dialog')).toBeHidden();

  expect(consoleErrors).toEqual([]);
});

test('offer letter: API refusal (no salary version in force) is shown verbatim inside the dialog', async ({
  page,
}) => {
  const consoleErrors = trackConsole(page);
  const world = newWorld({ letters: [], acceptances: {}, salaryVersions: [] });
  await signIn(page);
  await installMocks(page, world);

  await page.goto(`/employees/${EMP_ID}/offer-letter`);
  await expect(page.getByRole('heading', { level: 1, name: 'Offer Letter' })).toBeVisible();
  await expect(page.getByText('No salary version in force').first()).toBeVisible();

  await page.getByRole('button', { name: 'Generate offer letter' }).first().click();
  const dialog = page.getByRole('dialog');
  await expect(dialog.getByRole('heading', { name: 'Generate offer letter' })).toBeVisible();
  await expect(dialog).toContainText('No salary version in force');
  await dialog.getByRole('button', { name: 'Generate & release to employee portal' }).click();

  await expect(dialog).toBeVisible();
  await expect(dialog).toContainText(
    "this employee has no salary version in force: an offer states the employer's actual compensation, and there is none to state",
  );
  expect(world.requests).toContain(`POST /v1/employees/${EMP_ID}/letters`);
  await expect(
    page.getByText('Offer letter generated and released to the employee portal'),
  ).toHaveCount(0);

  // The API's 400 refusal is intentional here; the browser logs it as a
  // failed resource. Nothing else may be logged.
  const unexpected = consoleErrors.filter(
    (entry) => !/status of 400|HTTP 400 .*\/letters$/.test(entry),
  );
  expect(unexpected).toEqual([]);
});

test('offer letter: RBAC notice when payroll.view is missing; hr.view still reads and downloads letters', async ({
  page,
}) => {
  const consoleErrors = trackConsole(page);
  const world = newWorld();
  await signIn(page, ['hr.view', 'hr.write']);
  await installMocks(page, world);

  await page.goto(`/employees/${EMP_ID}/offer-letter`);
  await expect(page.getByRole('heading', { level: 1, name: 'Offer Letter' })).toBeVisible();

  const restrictionTitle = page.getByText('Generating an offer letter is restricted');
  await expect(restrictionTitle).toBeVisible();
  const restrictionBody = restrictionTitle.locator('..');
  await expect(restrictionBody).toContainText(
    'Issuing an offer letter needs hr.write and payroll.view access because the letter states compensation.',
  );
  await expect(page.getByText('Your current roles are missing: payroll.view.')).toBeVisible();
  await expect(page.getByRole('button', { name: 'Re-issue offer letter' })).toBeDisabled();

  // Reading, previewing and downloading still work for hr.view.
  await expect(page.getByText(LETTER_1_NUMBER).first()).toBeVisible();
  await expect(
    page.getByRole('button', { name: `Download PDF for ${LETTER_1_NUMBER}` }),
  ).toBeEnabled();
  await page.getByRole('button', { name: `Preview ${LETTER_1_NUMBER}` }).click();
  await expect(page.getByRole('dialog').getByText('Acme Industries Pvt Ltd')).toBeVisible();
  await page.getByRole('dialog').getByRole('button', { name: 'Close', exact: true }).click();
  expect(world.requests).not.toContain(`POST /v1/employees/${EMP_ID}/letters`);

  expect(consoleErrors).toEqual([]);
});

test('/employees: no Annual CTC on desktop/mobile, Compact view changes spacing on both, no delete controls', async ({
  page,
}) => {
  const consoleErrors = trackConsole(page);
  const world = newWorld();
  await signIn(page);
  await installMocks(page, world);

  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto('/employees');
  await expect(page.getByRole('heading', { level: 1, name: 'Employees' })).toBeVisible();
  await expect(page.getByRole('link', { name: 'Asha Sharma' }).first()).toBeVisible();

  // No Annual CTC header or cell (desktop), and no CTC fetches per row.
  await expect(page.locator('table thead th')).toHaveText([
    'Employee',
    'Code',
    'Joining',
    'Location',
    'Status',
  ]);
  await expect(page.getByText(/Annual CTC/i)).toHaveCount(0);
  await expect(page.locator('table tbody td', { hasText: '₹' })).toHaveCount(0);
  expect(world.requests.filter((request) => request.includes('/salary-versions'))).toEqual([]);

  // No employee delete controls or copy.
  await expect(page.getByRole('button', { name: /delete/i })).toHaveCount(0);
  await expect(page.getByRole('link', { name: /delete/i })).toHaveCount(0);
  await expect(page.getByText(/delete/i)).toHaveCount(0);

  // Desktop density: comfortable -> compact changes real table cell padding.
  const cell = page.locator('table tbody tr', { hasText: 'Asha Sharma' }).locator('td').first();
  const padding = async (locator: ReturnType<Page['locator']>) =>
    locator.evaluate((element) => {
      const style = window.getComputedStyle(element);
      return { top: style.paddingTop, left: style.paddingLeft };
    });

  await expect(cell).toBeVisible();
  expect(await padding(cell)).toEqual({ top: '10px', left: '12px' });
  const compactButton = page.getByRole('button', { name: 'Compact view' });
  await expect(compactButton).toHaveAttribute('aria-pressed', 'false');
  await compactButton.click();
  const comfortableButton = page.getByRole('button', { name: 'Comfortable view' });
  await expect(comfortableButton).toHaveAttribute('aria-pressed', 'true');
  expect(await padding(cell)).toEqual({ top: '6px', left: '10px' });
  // Toggle back to comfortable.
  await comfortableButton.click();
  await expect(page.getByRole('button', { name: 'Compact view' })).toHaveAttribute(
    'aria-pressed',
    'false',
  );
  expect(await padding(cell)).toEqual({ top: '10px', left: '12px' });

  // Mobile (390px): card list, no Annual CTC, Compact view visibly changes padding.
  await page.setViewportSize({ width: 390, height: 844 });
  await page.reload();
  const mobileCard = page.locator('button.mobile-employee-card', { hasText: 'Asha Sharma' }).first();
  await expect(mobileCard).toBeVisible();
  await expect(page.locator('table')).not.toBeVisible();
  await expect(mobileCard).toContainText('Joined');
  await expect(mobileCard).toContainText('Location');
  await expect(mobileCard).not.toContainText('Annual CTC');
  await expect(page.getByText(/Annual CTC/i)).toHaveCount(0);

  expect(await padding(mobileCard)).toEqual({ top: '12px', left: '12px' });
  const comfortableHeight = (await mobileCard.boundingBox())?.height ?? 0;
  await page.getByRole('button', { name: 'Compact view' }).click();
  await expect(page.getByRole('button', { name: 'Comfortable view' })).toHaveAttribute(
    'aria-pressed',
    'true',
  );
  expect(await padding(mobileCard)).toEqual({ top: '6px', left: '6px' });
  const compactHeight = (await mobileCard.boundingBox())?.height ?? 0;
  expect(compactHeight).toBeLessThan(comfortableHeight);

  // Zero horizontal overflow at 390px.
  const overflow = await page.evaluate(
    () => document.documentElement.scrollWidth - document.documentElement.clientWidth,
  );
  expect(overflow).toBe(0);

  expect(consoleErrors).toEqual([]);
});

test('axe-core: zero violations on /employees, Overview, Documents and Offer Letter; zero 390px overflow', async ({
  page,
}) => {
  test.setTimeout(180_000);
  const consoleErrors = trackConsole(page);
  const world = newWorld();
  await signIn(page);
  await installMocks(page, world);

  const routes: Array<{ path: string; ready: () => Promise<void> }> = [
    {
      path: '/employees',
      ready: async () => {
        await expect(page.getByRole('link', { name: 'Asha Sharma' }).first()).toBeVisible();
        // The DRAFT count resolves independently; wait for it so the header
        // button is not measured in its disabled (pre-fetch) state.
        await expect(page.getByRole('button', { name: /Activate DRAFT/ })).toBeEnabled();
      },
    },
    {
      path: `/employees/${EMP_ID}`,
      ready: async () => {
        await expect(page.getByRole('heading', { name: 'Employee details' })).toBeVisible();
        await expect(page.getByText('Shirt size', { exact: true })).toBeVisible();
      },
    },
    {
      path: `/employees/${EMP_ID}/documents`,
      ready: async () => {
        await expect(page.getByRole('heading', { name: 'Onboarding checklist' })).toBeVisible();
        await expect(page.getByRole('heading', { name: 'Bank accounts' })).toBeVisible();
        await expect(page.getByText('****9012', { exact: true })).toBeVisible();
      },
    },
    {
      path: `/employees/${EMP_ID}/offer-letter`,
      ready: async () => {
        await expect(page.getByText(LETTER_1_NUMBER).first()).toBeVisible();
        await expect(page.getByText('Generated - waiting for acceptance').first()).toBeVisible();
      },
    },
  ];

  for (const route of routes) {
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.goto(route.path);
    await route.ready();
    await page.waitForLoadState('networkidle').catch(() => undefined);
    // Evaluate colour contrast on the settled paint, not mid CSS transition
    // (a button that just moved from disabled opacity 0.55 to 1 would be
    // measured while fading and read as low contrast).
    await page.addStyleTag({
      content: '*, *::before, *::after { transition: none !important; animation: none !important; }',
    });
    await expectNoAxeViolations(page, route.path);

    const overflow = await overflowAt390(page);
    expect(overflow, `${route.path} @390px overflow`).toBe(0);
    await page.setViewportSize({ width: 360, height: 800 });
    const overflow360 = await page.evaluate(() => {
      const doc = document.documentElement;
      return doc.scrollWidth - doc.clientWidth;
    });
    expect(overflow360, `${route.path} @360px overflow`).toBe(0);
    expect(consoleErrors, `console errors after ${route.path}`).toEqual([]);
  }
});
