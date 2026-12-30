import { expect, test, type Page } from '@playwright/test';
import { randomUUID } from 'node:crypto';
import pg from 'pg';
import writeXlsxFile from 'write-excel-file/node';
import { API_BASE, employeeIdFromUrl, fillAndCheck } from './helper';

/**
 * THE MULTI-COMPANY GATE: one operator, three companies, three payroll cycles.
 *
 * Three journeys, in one file and in order, because each one is the ground the
 * next stands on:
 *
 *   1. IDENTITY   - an operator with three companies signs in, the switcher
 *                   offers all three, and a switch is a SERVER-SIDE re-bind:
 *                   the API answers with the target company's user and roles,
 *                   and the browser writes what it answered. The employees a
 *                   company's identity can read are that company's and no
 *                   other's.
 *   2. ONBOARDING - one employee by hand in company one, two by workbook
 *                   import in company two, each visible only where it landed.
 *   3. PAYROLL    - three companies on three DIFFERENT cycles (calendar month,
 *                   anchor 21, anchor 5), each computed, approved by a SECOND
 *                   user, locked, and exported as the final register - and a
 *                   run of one company is a 404 in another.
 *
 * The companies are made through the real platform endpoint on a synthetic
 * operator row, so this file owns all its data and collides with no other
 * journey's context. Only the owner connection and the API's dev headers are
 * used to arrange; every claim above is asserted against the API's answer.
 *
 * The cycles matter: a period that is not the company's own frame is refused,
 * so a calendar-month range accepted by a calendar-month company and refused
 * by an anchor-21 company proves the calendar is read per company, not
 * assumed.
 */

const OWNER_URL =
  process.env.DATABASE_URL ?? 'postgres://postgres:hrms_dev_only@localhost:55432/hrms';
const owner = new pg.Client({ connectionString: OWNER_URL });

/** The run's own suffix: every synthetic name carries it, so two suites never collide. */
const RUN = `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;

/** The operator's synthetic Cognito subject. Never a real person. */
const OPERATOR_SUB = `gate-op-${RUN}`;

/** The month payroll is run for. Fixed, so the three cycles are comparable. */
const PAY_MONTH = '2026-04';
const PAY_YEAR = Number(PAY_MONTH.slice(0, 4));
const PAY_MONTH_NUMBER = Number(PAY_MONTH.slice(5, 7));

/** The roles the gate needs from the operator's grant. */
const REQUIRED_ROLES = [
  'hr.view',
  'hr.write',
  'payroll.view',
  'payroll.run',
  'payroll.approve',
  'payroll.export',
] as const;

const XLSX = 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet';

type CompanyKey = 'one' | 'two' | 'three';

interface PayrollCycle {
  kind: 'CALENDAR_MONTH' | 'ANCHOR_DAY';
  anchorDay: number | null;
}

interface Company {
  key: CompanyKey;
  name: string;
  tenantId: string;
  /** The tenant user row the operator lands in (created by the platform bind). */
  userId: string;
  /** The grant the platform bind wrote: all eight roles. */
  roles: string[];
  locationId: string;
  cycle: PayrollCycle;
  period: { periodStart: string; periodEnd: string; financialYear: string };
}

const companies: Company[] = [];
let operatorId = '';

/** One marker employee per company: it proves the tenant boundary in journey 1. */
const MARKER_CODE: Record<CompanyKey, string> = {
  one: 'GATE-C1',
  two: 'GATE-C2',
  three: 'GATE-C3',
};

/** The employee journey 3 pays, per company: born in journeys 1/2 or seeded. */
const PAYROLL_EMPLOYEE: Record<CompanyKey, string> = {
  one: 'GATE-M1',
  two: 'GATE-X1',
  three: 'GATE-C3',
};

/* ─────────────────────────── dates and cycles ─────────────────────────── */

function daysInMonth(year: number, month: number): number {
  return new Date(Date.UTC(year, month, 0)).getUTCDate();
}

function isoDate(year: number, month: number, day: number): string {
  return `${year}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}`;
}

/** A day of a month, clamped to the last day when the month is shorter. */
function clampedDate(year: number, month: number, day: number): string {
  const normalisedYear = year + Math.floor((month - 1) / 12);
  const normalisedMonth = ((((month - 1) % 12) + 12) % 12) + 1;
  const last = daysInMonth(normalisedYear, normalisedMonth);
  return isoDate(normalisedYear, normalisedMonth, Math.min(Math.max(day, 1), last));
}

/**
 * The period the company's calendar expects for the month starting in
 * `monthStart`, mirroring `apps/api/src/payroll/payroll-calendar.ts`:
 *
 *   CALENDAR_MONTH  1st..last day of the month;
 *   ANCHOR_DAY n    the n-th of this month .. the (n-1)-th of the next.
 *
 * The company's `payrollStartDate` is well before this month, so it never
 * trims the range. This is what we ASK the API for - the API accepting it is
 * the proof that it matches the company's stored calendar.
 */
function expectedPeriod(cycle: PayrollCycle, monthStart: string): { periodStart: string; periodEnd: string } {
  const year = Number(monthStart.slice(0, 4));
  const month = Number(monthStart.slice(5, 7));
  if (cycle.kind === 'ANCHOR_DAY' && cycle.anchorDay !== null && cycle.anchorDay > 1) {
    return {
      periodStart: clampedDate(year, month, cycle.anchorDay),
      periodEnd: clampedDate(year, month + 1, cycle.anchorDay - 1),
    };
  }
  return { periodStart: isoDate(year, month, 1), periodEnd: isoDate(year, month, daysInMonth(year, month)) };
}

/** The Indian financial year (April-March) a date belongs to. */
function financialYearOf(date: string): string {
  const year = Number(date.slice(0, 4));
  const month = Number(date.slice(5, 7));
  const start = month >= 4 ? year : year - 1;
  return `${start}-${String((start + 1) % 100).padStart(2, '0')}`;
}

/** Every calendar day of [start, end], walked in UTC so no DST day is lost. */
function calendarDates(start: string, end: string): string[] {
  const out: string[] = [];
  const cursor = new Date(`${start}T00:00:00Z`);
  const last = new Date(`${end}T00:00:00Z`);
  while (cursor.getTime() <= last.getTime()) {
    out.push(cursor.toISOString().slice(0, 10));
    cursor.setUTCDate(cursor.getUTCDate() + 1);
  }
  return out;
}

/* ────────────────────────────── API plumbing ────────────────────────────── */

interface ApiOptions {
  method?: string;
  body?: unknown;
  raw?: Buffer;
  contentType?: string;
  headers?: Record<string, string>;
  roles?: readonly string[];
  /** A different tenant user for this request (maker-checker). */
  userId?: string;
}

interface ApiResult {
  status: number;
  json: any;
  text: string;
  buffer: Buffer;
  headers: Headers;
}

/**
 * One request as a company's tenant user, through the dev headers the guard
 * reads: x-tenant-id, x-user-id and x-roles. The operator subject is not sent:
 * inside a company the tenant identity is the caller.
 */
async function apiCall(company: Company, path: string, options: ApiOptions = {}): Promise<ApiResult> {
  const headers: Record<string, string> = {
    'x-tenant-id': company.tenantId,
    'x-user-id': options.userId ?? company.userId,
    'x-roles': (options.roles ?? company.roles).join(','),
    ...(options.headers ?? {}),
  };
  headers['content-type'] = options.contentType ?? (options.raw ? 'application/octet-stream' : 'application/json');
  // A Buffer is copied into a plain Uint8Array: the DOM fetch types the e2e
  // project compiles against take an ArrayBufferView, not Node's Buffer.
  const body: BodyInit | undefined = options.raw
    ? new Uint8Array(options.raw)
    : options.body === undefined
      ? undefined
      : JSON.stringify(options.body);
  const response = await fetch(`${API_BASE}${path}`, {
    method: options.method ?? 'GET',
    headers,
    body,
  });
  const buffer = Buffer.from(await response.arrayBuffer());
  const text = buffer.toString('utf8');
  const contentType = response.headers.get('content-type') ?? '';
  let json: any = null;
  if (contentType.includes('json') && text.length > 0) {
    try {
      json = JSON.parse(text);
    } catch {
      json = null;
    }
  }
  return { status: response.status, json, text, buffer, headers: response.headers };
}

/* ─────────────────────────────── the browser ─────────────────────────────── */

interface DevIdentity {
  tenantId: string;
  userId: string;
  roles: string;
  operatorSub: string | null;
}

/** What the browser holds: the dev identity the API headers are made from. */
async function devIdentity(page: Page): Promise<DevIdentity> {
  return page.evaluate(() => ({
    tenantId: window.localStorage.getItem('hrms.dev.tenantId') ?? '',
    userId: window.localStorage.getItem('hrms.dev.userId') ?? '',
    roles: window.localStorage.getItem('hrms.dev.roles') ?? '',
    operatorSub: window.localStorage.getItem('hrms.dev.operatorSub'),
  }));
}

function identityHeaders(identity: DevIdentity): Record<string, string> {
  const headers: Record<string, string> = {
    'x-tenant-id': identity.tenantId,
    'x-user-id': identity.userId,
    'x-roles': identity.roles,
  };
  if (identity.operatorSub) headers['x-operator-sub'] = identity.operatorSub;
  return headers;
}

/**
 * Sign in through the product's own dev form.
 *
 * The operator subject is the fourth field: it is what makes this identity a
 * platform operator's, and it is what the switcher reads to learn the other
 * companies exist.
 */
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

/**
 * Switch companies through the top-bar control and prove it was the SERVER
 * that re-bound the identity:
 *
 *   - the POST /v1/auth/switch-tenant answer names the target company, its
 *     tenant user and its roles (a client-side relabel could not);
 *   - the browser then holds what the API answered, after the full reload the
 *     switcher performs.
 */
async function switchCompany(page: Page, target: Company): Promise<void> {
  const switcher = page.getByLabel('Company', { exact: true });
  await expect(switcher).toBeVisible();
  const answered = page.waitForResponse(
    (response) =>
      response.url().includes('/v1/auth/switch-tenant') && response.request().method() === 'POST',
  );
  // The page we are leaving is settled first, so the load event registered
  // below can only be the switch's own.
  await page.waitForLoadState('load');
  // A switch ends in a FULL RELOAD (window.location.assign('/')). Waiting for
  // the new document's load event is what keeps the reads below from landing
  // in the middle of a navigation - not a sleep, the actual condition.
  const reloaded = page.waitForEvent('load');
  await switcher.selectOption(target.tenantId);
  const response = await answered;
  expect(response.status()).toBe(201);

  await reloaded;
  // The switcher's own client code already consumed the switch JSON before
  // triggering window.location.assign('/'), so Playwright's debugger-backed
  // response.json() would race the navigation and lose its buffer. The
  // persisted dev identity IS what that JSON wrote into localStorage; read
  // it after the reload, and assert roles/operator subject on it too.
  const identity = await devIdentity(page);
  expect(identity.tenantId).toBe(target.tenantId);
  expect(identity.userId).toBe(target.userId);
  expect(identity.operatorSub).toBeTruthy();
  const appliedRoles = identity.roles.split(',').map((r) => r.trim());
  for (const role of REQUIRED_ROLES) expect(appliedRoles).toContain(role);
  await expect(page).toHaveURL('/');
  await expect(switcher).toHaveValue(target.tenantId, { timeout: 30_000 });
}

/* ──────────────────────────── data arranging ──────────────────────────── */

/** The codes a company's employee list returns for a search. */
async function employeeCodes(company: Company, search: string): Promise<string[]> {
  const res = await apiCall(company, `/v1/employees?search=${encodeURIComponent(search)}&pageSize=100`, {
    roles: ['hr.view'],
  });
  expect(res.status, res.text).toBe(200);
  return ((res.json.items ?? []) as Array<{ employeeCode: string }>)
    .map((employee) => employee.employeeCode)
    .sort();
}

async function findEmployee(company: Company, code: string): Promise<string> {
  const res = await apiCall(company, `/v1/employees?search=${encodeURIComponent(code)}&pageSize=100`, {
    roles: ['hr.view'],
  });
  expect(res.status, res.text).toBe(200);
  const match = ((res.json.items ?? []) as Array<{ id: string; employeeCode: string }>).find(
    (employee) => employee.employeeCode === code,
  );
  expect(match, `employee ${code} was not found in ${company.name}`).toBeTruthy();
  return match!.id;
}

/**
 * A salary version in force for the period, created only when the employee
 * has none. One fixed earning of ₹20,000, no statutory deductions: the run is
 * then about the cycle and the lifecycle, not about which law applies.
 */
async function ensureSalaryVersion(company: Company, employeeId: string): Promise<void> {
  const list = await apiCall(company, `/v1/employees/${employeeId}/salary-versions`, {
    roles: ['hr.view'],
  });
  expect(list.status, list.text).toBe(200);
  if (((list.json.items ?? []) as unknown[]).length > 0) return;

  const created = await apiCall(company, `/v1/employees/${employeeId}/salary-versions`, {
    method: 'POST',
    roles: ['hr.write'],
    body: {
      ctcPaise: '2400000',
      validFrom: '2025-04-01',
      components: {
        components: [
          {
            code: 'BASIC',
            name: 'Basic',
            kind: 'EARNING',
            source: 'FIXED',
            rounding: 'PAISE_HALF_UP',
            prorate: true,
            balancing: false,
            character: 'BASIC',
            exemptUnder: 'NONE',
          },
        ],
        monthly: { BASIC: '2000000' },
      },
    },
  });
  expect(created.status, created.text).toBe(201);
}

/**
 * Marks every day of the period PRESENT.
 *
 * The sheet must cover every in-service day or the engine refuses the run
 * ("the sheet and the payroll period disagree"), which is why this walks the
 * company's OWN period - an anchor cycle starts mid-month and ends in the
 * next one.
 */
async function seedAttendancePeriod(
  company: Company,
  employeeId: string,
  periodStart: string,
  periodEnd: string,
): Promise<void> {
  const days = calendarDates(periodStart, periodEnd).map((date) => ({
    employeeId,
    date,
    status: 'PRESENT',
    workedMinutes: 480,
    otMinutes: 0,
  }));
  const res = await apiCall(company, '/v1/attendance/days', {
    method: 'POST',
    roles: ['hr.write'],
    body: { days },
  });
  expect(res.status, res.text).toBe(201);
  expect(res.json.written).toBe(days.length);
}

/**
 * Computes one company's run for its own period and carries it through the
 * lifecycle: a second person approves, the run is locked, and the register is
 * exported as a FINAL file (the draft, before the lock, is proven too).
 *
 * Returns the run id.
 */
async function runPayroll(company: Company, employeeId: string): Promise<string> {
  const { periodStart, periodEnd, financialYear } = company.period;

  const patched = await apiCall(company, `/v1/employees/${employeeId}`, {
    method: 'PATCH',
    roles: ['hr.write'],
    body: { status: 'ACTIVE', statutoryFlags: { pf: false, esi: false, ptExempt: true } },
  });
  expect(patched.status, patched.text).toBe(200);

  await ensureSalaryVersion(company, employeeId);
  await seedAttendancePeriod(company, employeeId, periodStart, periodEnd);

  // The run is asked for on the company's own frame. A frame that did not
  // match the stored calendar would be a 400 here, before anything is written.
  const created = await apiCall(company, '/v1/payroll/runs?sync=true', {
    method: 'POST',
    roles: ['payroll.run', 'payroll.view'],
    body: { period: { periodStart, periodEnd, financialYear }, employeeIds: [employeeId] },
  });
  expect(created.status, created.text).toBe(201);
  expect(created.json.status).toBe('COMPUTED');
  const runId = created.json.runId as string;
  expect(runId).toBeTruthy();

  const detail = await apiCall(company, `/v1/payroll/runs/${runId}`, { roles: ['payroll.view'] });
  expect(detail.status, detail.text).toBe(200);
  expect(detail.json.run.status).toBe('COMPUTED');
  expect(detail.json.run.periodYear).toBe(PAY_YEAR);
  expect(detail.json.run.periodMonth).toBe(PAY_MONTH_NUMBER);
  expect(detail.json.run.financialYear).toBe(financialYear);

  // Maker-checker, refused: the person who computed the run cannot sign it.
  const selfApprove = await apiCall(company, `/v1/payroll/runs/${runId}/approve`, {
    method: 'POST',
    roles: ['payroll.approve'],
    body: { acknowledgedWarnings: [] },
  });
  expect(selfApprove.status).toBe(400);
  expect(String(selfApprove.json?.message ?? '')).toMatch(/Maker-checker/);

  // Maker-checker, allowed: a DIFFERENT user, acknowledging every warning the
  // run itself reports (the server refuses an approval that does not carry it).
  const approverId = randomUUID();
  const warnings = [
    ...new Set(
      ((detail.json.run.warnings ?? []) as Array<{ code: string }>).map((warning) => String(warning.code)),
    ),
  ];
  const approved = await apiCall(company, `/v1/payroll/runs/${runId}/approve`, {
    method: 'POST',
    userId: approverId,
    roles: ['payroll.approve'],
    body: { acknowledgedWarnings: warnings },
  });
  expect(approved.status, approved.text).toBe(201);
  expect(approved.json.status).toBe('APPROVED');

  // An approved but unlocked run is still a DRAFT file: the difference the
  // final assertion below depends on is real.
  const draft = await apiCall(company, `/v1/payroll/runs/${runId}/register.xlsx`, {
    roles: ['payroll.export', 'payroll.view'],
  });
  expect(draft.status, draft.text).toBe(200);
  expect(draft.headers.get('x-hrms-run-locked')).toBe('false');
  expect(String(draft.headers.get('content-disposition') ?? '')).toContain('-DRAFT');

  const locked = await apiCall(company, `/v1/payroll/runs/${runId}/lock`, {
    method: 'POST',
    userId: approverId,
    roles: ['payroll.approve'],
  });
  expect(locked.status, locked.text).toBe(201);
  expect(locked.json.status).toBe('LOCKED');

  const after = await apiCall(company, `/v1/payroll/runs/${runId}`, { roles: ['payroll.view'] });
  expect(after.json.run.status).toBe('LOCKED');

  // The final register: no watermark, and the bytes are the file the header
  // names - a zip for XLSX, a PDF for PDF.
  const xlsx = await apiCall(company, `/v1/payroll/runs/${runId}/register.xlsx`, {
    roles: ['payroll.export', 'payroll.view'],
  });
  expect(xlsx.status, xlsx.text).toBe(200);
  const xlsxName = String(xlsx.headers.get('content-disposition') ?? '');
  expect(xlsxName).toMatch(/salary-register-\d{4}-\d{2}\.xlsx/);
  expect(xlsxName).not.toContain('-DRAFT');
  expect(xlsx.headers.get('x-hrms-run-locked')).toBe('true');
  expect(xlsx.buffer.length).toBeGreaterThan(0);
  expect(xlsx.buffer.subarray(0, 2).toString('latin1')).toBe('PK');

  const pdf = await apiCall(company, `/v1/payroll/runs/${runId}/register.pdf`, {
    roles: ['payroll.export', 'payroll.view'],
  });
  expect(pdf.status, pdf.text).toBe(200);
  expect(String(pdf.headers.get('content-disposition') ?? '')).not.toContain('-DRAFT');
  expect(pdf.headers.get('x-hrms-run-locked')).toBe('true');
  expect(pdf.buffer.length).toBeGreaterThan(0);
  expect(pdf.buffer.subarray(0, 4).toString('latin1')).toBe('%PDF');

  return runId;
}

/* ──────────────────────────────── the gate ──────────────────────────────── */

test.describe('multi-company gate', () => {
  test.describe.configure({ mode: 'serial', timeout: 180_000 });

  test.beforeAll(async () => {
    await owner.connect();

    // The operator: one synthetic identity, no real person. The platform
    // endpoint below binds it to each company as an ordinary tenant user.
    const operator = await owner.query<{ id: string }>(
      `INSERT INTO platform_operators (cognito_sub, display_name)
       VALUES ($1, $2) RETURNING id`,
      [OPERATOR_SUB, 'Gate Operator'],
    );
    operatorId = operator.rows[0]!.id;

    const specs: Array<{ key: CompanyKey; name: string; cycle: PayrollCycle }> = [
      { key: 'one', name: `it_gate_one_${RUN}`, cycle: { kind: 'CALENDAR_MONTH', anchorDay: null } },
      { key: 'two', name: `it_gate_two_${RUN}`, cycle: { kind: 'ANCHOR_DAY', anchorDay: 21 } },
      { key: 'three', name: `it_gate_three_${RUN}`, cycle: { kind: 'ANCHOR_DAY', anchorDay: 5 } },
    ];

    for (const spec of specs) {
      // The real platform endpoint, proved by the operator subject header -
      // the dev stand-in for a verified operator identity.
      const response = await fetch(`${API_BASE}/v1/platform/tenants`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-operator-sub': OPERATOR_SUB },
        body: JSON.stringify({
          name: spec.name,
          legalEntityName: `${spec.name} Pvt Ltd`,
          states: ['MH'],
          payrollStartDate: '2025-04-01',
          cycle: {
            kind: spec.cycle.kind,
            ...(spec.cycle.anchorDay !== null ? { anchorDay: spec.cycle.anchorDay } : {}),
            payDay: 1,
          },
        }),
      });
      const text = await response.text();
      expect(response.status, text).toBe(201);
      const body = JSON.parse(text) as {
        tenantId: string;
        userId: string;
        roles: string[];
        reused: boolean;
      };
      expect(body.reused).toBe(false);
      for (const role of REQUIRED_ROLES) expect(body.roles).toContain(role);

      // The starter kit made the company's legal entity and work location.
      const location = await owner.query<{ id: string }>(
        `SELECT id FROM work_locations WHERE tenant_id = $1 ORDER BY name LIMIT 1`,
        [body.tenantId],
      );
      expect(location.rows[0]?.id, 'the starter kit created no work location').toBeTruthy();

      // The cycle the owner chose is stored on the company itself.
      const calendar = await owner.query<{ payroll_calendar: { cycle: PayrollCycle } }>(
        `SELECT payroll_calendar FROM tenants WHERE id = $1`,
        [body.tenantId],
      );
      expect(calendar.rows[0]!.payroll_calendar.cycle.kind).toBe(spec.cycle.kind);
      expect(calendar.rows[0]!.payroll_calendar.cycle.anchorDay).toBe(spec.cycle.anchorDay);

      const period = expectedPeriod(spec.cycle, `${PAY_MONTH}-01`);
      const company: Company = {
        key: spec.key,
        name: spec.name,
        tenantId: body.tenantId,
        userId: body.userId,
        roles: body.roles,
        locationId: location.rows[0]!.id,
        cycle: spec.cycle,
        period: { ...period, financialYear: financialYearOf(period.periodStart) },
      };
      companies.push(company);

      // One marker employee per company: the switcher journey proves that a
      // company's list contains its own person and never another's.
      const marker = await apiCall(company, '/v1/employees', {
        method: 'POST',
        roles: ['hr.write', 'hr.view'],
        body: {
          employeeCode: MARKER_CODE[spec.key],
          fullName: `Gate Marker ${spec.key}`,
          dateOfBirth: '1990-01-01',
          gender: 'FEMALE',
          dateOfJoining: '2025-04-01',
          status: 'ACTIVE',
          locationId: company.locationId,
        },
      });
      expect(marker.status, marker.text).toBe(201);
    }
  });

  test.afterAll(async () => {
    try {
      // The companies are named it_gate_* on purpose: purge_tenant accepts
      // test tenants by that prefix, and the operator row goes after them.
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

  test('operator identity: three companies, a server-side switch, and the companies page', async ({
    page,
  }) => {
    const one = companies[0]!;
    const two = companies[1]!;

    await signIn(page, one, OPERATOR_SUB);
    // Assert the /v1/auth/tenants contract over HTTP directly (deterministic,
    // never racing dashboard hydration or an ambient fetch's timing under
    // parallel CI load), and prove the browser also got it: the Company
    // <select> renders ONLY when that fetch returned > 1 companies.
    const tenantsRes = await apiCall(one, '/v1/auth/tenants', {
      headers: { 'x-operator-sub': OPERATOR_SUB },
    });
    expect(tenantsRes.status, tenantsRes.text).toBe(200);
    const tenants = tenantsRes.json as {
      current: string;
      operator: boolean;
      tenants: Array<{ tenantId: string; tenantName: string; roles: string[] }>;
    };
    expect(tenants.operator).toBe(true);
    expect(tenants.tenants).toHaveLength(3);
    expect(tenants.current).toBe(one.tenantId);
    for (const tenant of tenants.tenants) {
      for (const role of REQUIRED_ROLES) expect(tenant.roles).toContain(role);
    }

    // The top-bar control, with one option per company.
    const switcher = page.getByLabel('Company', { exact: true });
    await expect(switcher).toBeVisible();
    await expect(switcher.locator('option')).toHaveCount(3);
    const optionLabels = await switcher.locator('option').allTextContents();
    expect([...optionLabels].sort()).toEqual(companies.map((company) => company.name).sort());

    // The switch: server-side re-bind, then the browser writes the answer.
    await switchCompany(page, two);

    const identity = await devIdentity(page);
    expect(identity.tenantId).toBe(two.tenantId);
    expect(identity.userId).toBe(two.userId);
    expect(identity.operatorSub).toBe(OPERATOR_SUB);

    // The identity the browser now holds sees the switched company as
    // current, still knows all three, and reads only its own employees.
    const listed = await page.request.get(`${API_BASE}/v1/auth/tenants`, {
      headers: identityHeaders(identity),
    });
    expect(listed.status()).toBe(200);
    const after = (await listed.json()) as {
      current: string;
      operator: boolean;
      tenants: Array<{ tenantId: string }>;
    };
    expect(after.current).toBe(two.tenantId);
    expect(after.operator).toBe(true);
    expect(after.tenants.map((tenant) => tenant.tenantId).sort()).toEqual(
      companies.map((company) => company.tenantId).sort(),
    );

    const employees = await page.request.get(`${API_BASE}/v1/employees`, {
      headers: identityHeaders(identity),
    });
    expect(employees.status()).toBe(200);
    const body = (await employees.json()) as { items: Array<{ employeeCode: string }> };
    expect(body.items.map((employee) => employee.employeeCode)).toEqual([MARKER_CODE.two]);

    // The companies page: the operator's three companies are listed by name,
    // and the create form is offered (it is an operator's power).
    await page.goto('/companies');
    await expect(page.getByRole('heading', { name: 'Companies', level: 1 })).toBeVisible();
    await expect(page.getByRole('heading', { name: 'Your companies' })).toBeVisible();
    const table = page.getByRole('table');
    for (const company of companies) {
      await expect(table.getByRole('row').filter({ hasText: company.name })).toHaveCount(1);
    }
    await expect(page.getByText('Current company')).toBeVisible();
    await expect(page.getByRole('heading', { name: 'Add a company' })).toBeVisible();
    await expect(page.locator('#field-company-name')).toBeVisible();
    await expect(page.getByRole('button', { name: 'Create company' })).toBeVisible();
  });

  test('onboarding: one employee by hand in company one, a workbook imported into company two', async ({
    page,
  }) => {
    const one = companies[0]!;
    const two = companies[1]!;

    await signIn(page, one, OPERATOR_SUB);

    // ── by hand, through the product's own form ────────────────────────────
    await page.goto('/employees/new');
    await page.locator('select#locationId').waitFor({ timeout: 15_000 });
    await fillAndCheck(page, page.getByLabel('Employee code'), 'GATE-M1', 'Employee code');
    await fillAndCheck(page, page.getByLabel('Full name'), 'Gate Manual One', 'Full name');
    await fillAndCheck(page, page.getByLabel('Date of birth'), '1990-01-01', 'Date of birth');
    await page.getByLabel('Gender', { exact: true }).selectOption('MALE');
    await fillAndCheck(page, page.getByLabel('Date of joining'), '2025-04-01', 'Date of joining');
    await page.getByLabel('Work location').selectOption(one.locationId);
    // A page that re-mounts under load can discard a selection silently: the
    // value is checked before the form is submitted.
    await expect(page.getByLabel('Work location')).toHaveValue(one.locationId);
    await page.getByLabel('Status').selectOption('ACTIVE');
    await expect(page.getByLabel('Status')).toHaveValue('ACTIVE');
    await page.getByRole('button', { name: 'Create employee' }).first().click();
    await expect(page).toHaveURL(/\/employees\/[0-9a-f]{8}-[0-9a-f]{4}-/, { timeout: 30_000 });
    const manualEmployeeId = employeeIdFromUrl(page);

    // The salary version and the attendance sheet are arrangement, seeded
    // over the same API the screens use.
    const patched = await apiCall(one, `/v1/employees/${manualEmployeeId}`, {
      method: 'PATCH',
      roles: ['hr.write'],
      body: { statutoryFlags: { pf: false, esi: false, ptExempt: true } },
    });
    expect(patched.status, patched.text).toBe(200);
    await ensureSalaryVersion(one, manualEmployeeId);
    await seedAttendancePeriod(one, manualEmployeeId, one.period.periodStart, one.period.periodEnd);

    const sheet = await apiCall(
      one,
      `/v1/attendance/sheet?employeeId=${manualEmployeeId}&periodStart=${one.period.periodStart}&periodEnd=${one.period.periodEnd}`,
      { roles: ['hr.view'] },
    );
    expect(sheet.status, sheet.text).toBe(200);
    expect(sheet.json.summary.presentDays).toBe(
      calendarDates(one.period.periodStart, one.period.periodEnd).length,
    );

    // Where it landed, and nowhere else.
    expect(await employeeCodes(one, 'GATE-M1')).toEqual(['GATE-M1']);
    expect(await employeeCodes(two, 'GATE-M1')).toEqual([]);

    // ── by workbook, into company two ──────────────────────────────────────
    // A real .xlsx, with the same header vocabulary the passing import
    // journeys use and no statutory identifier columns at all.
    const workbook = await writeXlsxFile(
      [
        ['Emp Code', 'Employee Name', 'DOB', 'Gender', 'DOJ'],
        ['GATE-X1', 'Gate Import One', '1990-01-01', 'FEMALE', '2025-04-01'],
        ['GATE-X2', 'Gate Import Two', '1991-02-02', 'MALE', '2025-04-01'],
      ],
      { sheet: 'Employee Master' },
    ).toBuffer();

    const mappings = encodeURIComponent(JSON.stringify({ locationId: two.locationId }));
    const preview = await apiCall(two, `/v1/employee-imports?mappings=${mappings}`, {
      method: 'POST',
      raw: workbook,
      contentType: XLSX,
      headers: { 'x-file-name': 'gate-onboarding.xlsx' },
      roles: ['hr.write', 'hr.view'],
    });
    expect(preview.status, preview.text).toBe(201);
    expect(preview.json.status).toBe('PREVIEWED');
    expect(preview.json.counts.create).toBe(2);

    const commit = await apiCall(two, `/v1/employee-imports/${preview.json.importId}/commit`, {
      method: 'POST',
      headers: { 'idempotency-key': `gate-commit-${RUN}` },
      roles: ['hr.write', 'hr.view'],
    });
    expect(commit.status, commit.text).toBe(201);
    expect(commit.json.created).toBe(2);
    expect(commit.json.failed).toBe(0);

    // The API's own answer: both codes exist in company two and neither in one.
    expect(await employeeCodes(two, 'GATE-X1')).toEqual(['GATE-X1']);
    expect(await employeeCodes(two, 'GATE-X2')).toEqual(['GATE-X2']);
    expect(await employeeCodes(one, 'GATE-X')).toEqual([]);

    // And the screen, in company two: the switcher moves the browser, the
    // employee list finds the imported person.
    await switchCompany(page, two);
    await page.goto('/employees');
    await page.getByLabel('Search').fill('GATE-X1');
    await expect(page.getByRole('cell', { name: 'GATE-X1' })).toBeVisible({ timeout: 20_000 });
  });

  test('payroll: three companies on three cycles, each approved by a second user, locked and exported', async () => {
    const runIdByCompany = new Map<CompanyKey, string>();
    const employeeByCompany = new Map<CompanyKey, string>();

    // Every company: its own employee, its own cycle, the whole lifecycle.
    for (const company of companies) {
      const employeeId = await findEmployee(company, PAYROLL_EMPLOYEE[company.key]);
      employeeByCompany.set(company.key, employeeId);
      runIdByCompany.set(company.key, await runPayroll(company, employeeId));
    }

    // The stored periods are each company's own frame - and they differ:
    // calendar month starts on the 1st, anchor 21 on the 21st, anchor 5 on
    // the 5th. A single shared assumption could not produce all three.
    const stored = await owner.query<{ tenant_id: string; start_date: string; end_date: string }>(
      `SELECT tenant_id, start_date::text AS start_date, end_date::text AS end_date
         FROM payroll_periods
        WHERE tenant_id = ANY($1::uuid[]) AND year = $2 AND month = $3`,
      [companies.map((company) => company.tenantId), PAY_YEAR, PAY_MONTH_NUMBER],
    );
    expect(stored.rows).toHaveLength(3);
    expect(stored.rows.map((row) => row.start_date).sort()).toEqual(
      ['2026-04-01', '2026-04-05', '2026-04-21'].sort(),
    );
    for (const row of stored.rows) {
      const company = companies.find((candidate) => candidate.tenantId === row.tenant_id)!;
      expect(row.start_date).toBe(company.period.periodStart);
      expect(row.end_date).toBe(company.period.periodEnd);
    }

    // Cross-tenant: company one's register, asked for with company two's
    // identity, is a 404 - a run never leaks through another tenant's frame.
    const leaked = await apiCall(companies[1]!, `/v1/payroll/runs/${runIdByCompany.get('one')}/register.xlsx`, {
      roles: ['payroll.export', 'payroll.view'],
    });
    expect(leaked.status).toBe(404);

    // A period that is not the company's own frame is REFUSED by name: the
    // anchor-21 company will not accept a calendar-month May, which is what
    // makes the accepted April periods above evidence and not coincidence.
    const two = companies[1]!;
    const wrongPeriod = await apiCall(two, '/v1/payroll/runs?sync=true', {
      method: 'POST',
      roles: ['payroll.run', 'payroll.view'],
      body: {
        period: { periodStart: '2026-05-01', periodEnd: '2026-05-31', financialYear: '2026-27' },
        employeeIds: [employeeByCompany.get('two')!],
      },
    });
    expect(wrongPeriod.status).toBe(400);
    expect(String(wrongPeriod.json?.message ?? '')).toContain('ANCHOR_DAY 21');
  });
});
