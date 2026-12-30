'use client';

import { AUTH_MODE, authHeaders, getDevContext, setDevContext } from './api';

export const API_BASE =
  process.env.NEXT_PUBLIC_API_BASE_URL ?? 'http://localhost:3000';

export async function fetchAuthConfig(): Promise<{ authorizationUrl: string }> {
  const res = await fetch(`${API_BASE}/v1/auth/config`, { credentials: 'include' });
  if (!res.ok) throw new Error('auth config unavailable');
  return res.json();
}

export async function beginLogin(): Promise<void> {
  const cfg = await fetchAuthConfig();
  window.location.href = cfg.authorizationUrl;
}

/**
 * Redeem an invite code and start the sign-in.
 *
 * The code goes in a POST body, never in a URL: a code in a URL is a bearer
 * credential that travels through logs, referrers and history. The API
 * answers with the identity provider's authorization URL and the browser
 * goes there, exactly like an ordinary sign-in.
 */
export async function beginJoin(code: string): Promise<void> {
  const res = await fetch(`${API_BASE}/v1/auth/join`, {
    method: 'POST',
    credentials: 'include',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ code }),
  });
  const text = await res.text();
  let body: any = null;
  if (text.length > 0) {
    try {
      body = JSON.parse(text);
    } catch {
      body = null;
    }
  }
  if (!res.ok) {
    throw new Error(body?.message ?? body?.error ?? `the invite could not be redeemed (${res.status})`);
  }
  window.location.href = body.authorizationUrl;
}

/**
 * What to do when you have no account.
 *
 * The answer is deliberately dull - it names no employer and reveals
 * nothing - but it is an answer, and it is not an error page.
 */
export async function fetchSelfSignup(): Promise<{
  available: boolean;
  method: string;
  instructions: string[];
  notice: string;
}> {
  const res = await fetch(`${API_BASE}/v1/auth/self-signup`, { credentials: 'include' });
  if (!res.ok) throw new Error('the sign-up guidance is unavailable');
  return res.json();
}

export interface MeResponse {
  tenantId: string;
  userId: string;
  roles: string[];
  /** The person's name and email, and the scope their membership carries. */
  email: string | null;
  fullName: string | null;
  employeeId: string | null;
  entityId: string | null;
}

export async function fetchMe(): Promise<MeResponse | null> {
  const res = await fetch(`${API_BASE}/v1/auth/me`, { credentials: 'include' });
  if (res.status === 401) return null;
  if (!res.ok) throw new Error('me failed');
  return res.json();
}

export async function logout(): Promise<void> {
  await fetch(`${API_BASE}/v1/auth/logout`, { method: 'POST', credentials: 'include' });
}

/* ────────────────────────────── many companies ────────────────────────────── */

/**
 * ONE person may hold a seat in SEVERAL companies.
 *
 * The shapes below are the API's, not this app's invention: the company
 * carries a NAME for a human and an id for the machine, and the browser
 * shows the name and keeps the id to itself. A uuid is never a label.
 */
export interface TenantSummary {
  tenantId: string;
  tenantName: string;
  roles: string[];
  userId: string | null;
  headcount: number;
  lastRunStatus: string | null;
  lastRunAt: string | null;
  createdAt: string | null;
  /**
   * True for the company this identity is in right now.
   *
   * The sign-in surface says so; the platform list does not, and says
   * nothing instead - an optional field is the honest shape for both.
   */
  current?: boolean;
}

export interface TenantsResponse {
  /** The company this identity is in right now. */
  current: string;
  /** Whether this identity is a platform operator's. */
  operator: boolean;
  tenants: TenantSummary[];
}

export interface SwitchTenantResponse {
  tenantId: string;
  userId: string;
  roles: string[];
  switched: boolean;
}

export interface PlatformTenantsResponse {
  items: TenantSummary[];
}

export type CycleKind = 'CALENDAR_MONTH' | 'ANCHOR_DAY';

export interface CreateCompanyBody {
  name: string;
  legalEntityName?: string;
  /** Two-letter state codes; at least one. */
  states: string[];
  /** YYYY-MM-DD. */
  payrollStartDate?: string;
  cycle?: {
    kind: CycleKind;
    anchorDay?: number;
    payDay?: number;
    attendanceCutoffDay?: number;
  };
}

export interface CreatedCompany {
  tenantId: string;
  name: string;
  userId: string;
  roles: string[];
  /** True when a company of this name already existed for this operator. */
  reused: boolean;
  kit: Record<string, number>;
}

/**
 * The headers and the credentials a request carries.
 *
 * Dev mode proves the caller with the dev headers - the tenant, the user,
 * the roles and, for an operator, the operator subject. Jwt mode proves
 * nothing in the browser: the session cookie is HttpOnly and travels with
 * the request that asks for credentials.
 */
function platformInit(json: boolean): { headers: Headers; credentials: RequestCredentials } {
  const headers = new Headers();
  if (json) headers.set('content-type', 'application/json');
  authHeaders(headers);
  return { headers, credentials: AUTH_MODE === 'dev' ? 'omit' : 'include' };
}

/**
 * The failure, in the API's own words.
 *
 * The API says why it refused - "this account may not enter that company",
 * "a state code must be two letters" - and a screen that replaces that with
 * "request failed" throws away the only useful part of the answer.
 */
async function apiFailure(res: Response, fallback: string): Promise<Error> {
  const text = await res.text();
  let payload: { message?: string; error?: string } | null = null;
  try {
    payload = text.length > 0 ? (JSON.parse(text) as { message?: string; error?: string }) : null;
  } catch {
    payload = null;
  }
  return new Error(payload?.message ?? payload?.error ?? fallback);
}

/**
 * The companies this identity may enter.
 *
 * `null` means there is no identity at all - a 401 - which is not an error
 * to shout about but an answer: this browser is not signed in.
 */
export async function fetchTenants(): Promise<TenantsResponse | null> {
  const { headers, credentials } = platformInit(false);
  const res = await fetch(`${API_BASE}/v1/auth/tenants`, { headers, credentials });
  if (res.status === 401) {
    // The body is drained before answering, even though nothing reads it: an
    // unread response body keeps the request open in the browser, and the
    // sign-in redirect navigates away from this page - so the request would
    // never finish, holding `networkidle` (and the connection) forever.
    await res.text().catch(() => undefined);
    return null;
  }
  if (!res.ok) throw await apiFailure(res, 'the companies could not be read');
  return (await res.json()) as TenantsResponse;
}

/**
 * Enter another company.
 *
 * The server re-binds the session: in jwt mode the old session dies and a
 * new cookie is set, so the browser must RELOAD and nothing of the previous
 * company may survive. In dev mode there is no cookie, and the answer says
 * what the browser must write instead.
 */
export async function switchTenant(tenantId: string): Promise<SwitchTenantResponse> {
  const { headers, credentials } = platformInit(true);
  const res = await fetch(`${API_BASE}/v1/auth/switch-tenant`, {
    method: 'POST',
    headers,
    credentials,
    body: JSON.stringify({ tenantId }),
  });
  if (!res.ok) throw await apiFailure(res, 'the company could not be switched');
  return (await res.json()) as SwitchTenantResponse;
}

/** The companies a platform operator may enter. Operator only. */
export async function fetchPlatformTenants(): Promise<PlatformTenantsResponse> {
  const { headers, credentials } = platformInit(false);
  const res = await fetch(`${API_BASE}/v1/platform/tenants`, { headers, credentials });
  if (!res.ok) throw await apiFailure(res, 'the companies could not be listed');
  return (await res.json()) as PlatformTenantsResponse;
}

/** Create a company for this operator. */
export async function createCompany(body: CreateCompanyBody): Promise<CreatedCompany> {
  const { headers, credentials } = platformInit(true);
  const res = await fetch(`${API_BASE}/v1/platform/tenants`, {
    method: 'POST',
    headers,
    credentials,
    body: JSON.stringify(body),
  });
  if (!res.ok) throw await apiFailure(res, 'the company could not be created');
  return (await res.json()) as CreatedCompany;
}

export interface DeleteCompanyResponse {
  deleted: boolean;
  closed: boolean;
  tenantId: string;
  tenantName: string;
  alreadyClosed?: boolean;
  sessionsRevoked?: number;
  accessLinksRemoved?: number;
}

/**
 * Delete (close) a company for this operator. The caller's login password is
 * sent in the POST body over HTTPS and verified with Cognito on the server —
 * never stored in the browser and never put in a URL or query string.
 */
export async function deleteCompany(tenantId: string, password: string): Promise<DeleteCompanyResponse> {
  const { headers, credentials } = platformInit(true);
  const res = await fetch(`${API_BASE}/v1/platform/tenants/${encodeURIComponent(tenantId)}/delete`, {
    method: 'POST',
    headers,
    credentials,
    body: JSON.stringify({ password }),
  });
  if (!res.ok) {
    throw await apiFailure(
      res,
      res.status === 401 ? 'Incorrect password — company was NOT deleted' : 'the company could not be deleted',
    );
  }
  return (await res.json()) as DeleteCompanyResponse;
}

/* ───────────────────── company client portal logins ───────────────────── */

export type ClientRolePreset = 'HR_EDITOR' | 'PAYROLL_PREPARER' | 'COMPANY_OPERATOR';

export interface ClientPortalLoginItem {
  userId: string;
  email: string | null;
  fullName: string;
  status: string;
  roles: string[];
  createdAt?: string;
}

export interface CreatedClientLogin {
  loginId: string;
  password: string;
  tenantId: string;
  tenantName: string;
  userId: string;
  roles: string[];
  preset: string;
  portalUrl: string;
}

export async function listClientLogins(
  tenantId: string,
): Promise<{ items: ClientPortalLoginItem[] }> {
  const { headers, credentials } = platformInit(false);
  const res = await fetch(
    `${API_BASE}/v1/platform/tenants/${encodeURIComponent(tenantId)}/client-logins`,
    { headers, credentials },
  );
  if (!res.ok) throw await apiFailure(res, 'the client logins could not be read');
  return (await res.json()) as { items: ClientPortalLoginItem[] };
}

/**
 * Create a company-scoped client login. The password comes back ONCE in this
 * response for the master operator to share with the client; it is never
 * persisted in the browser.
 */
export async function createClientLogin(
  tenantId: string,
  body: { email: string; password?: string; rolePreset: ClientRolePreset },
): Promise<CreatedClientLogin> {
  const { headers, credentials } = platformInit(true);
  const res = await fetch(
    `${API_BASE}/v1/platform/tenants/${encodeURIComponent(tenantId)}/client-logins`,
    { method: 'POST', headers, credentials, body: JSON.stringify(body) },
  );
  if (!res.ok) throw await apiFailure(res, 'the client login could not be created');
  return (await res.json()) as CreatedClientLogin;
}

export async function resetClientLoginPassword(
  tenantId: string,
  body: { userId: string; password?: string },
): Promise<{ reset: boolean; password: string }> {
  const { headers, credentials } = platformInit(true);
  const res = await fetch(
    `${API_BASE}/v1/platform/tenants/${encodeURIComponent(tenantId)}/client-logins/password`,
    { method: 'POST', headers, credentials, body: JSON.stringify(body) },
  );
  if (!res.ok) throw await apiFailure(res, 'the client login password could not be reset');
  return (await res.json()) as { reset: boolean; password: string };
}

export async function setClientLoginEnabled(
  tenantId: string,
  body: { userId: string; enabled: boolean },
): Promise<{ userId: string; enabled: boolean }> {
  const { headers, credentials } = platformInit(true);
  const res = await fetch(
    `${API_BASE}/v1/platform/tenants/${encodeURIComponent(tenantId)}/client-logins/status`,
    { method: 'POST', headers, credentials, body: JSON.stringify(body) },
  );
  if (!res.ok) throw await apiFailure(res, 'the client login status could not be changed');
  return (await res.json()) as { userId: string; enabled: boolean };
}

/**
 * Write the identity the API just handed back, in dev mode.
 *
 * A dev-mode switch has no cookie to set: the server answers with the
 * company, the user and the roles of the company being entered, and the
 * browser puts them where the dev headers will find them. The operator
 * subject is KEPT - the person is still the operator after the switch.
 */
export function applyDevIdentity(result: { tenantId: string; userId: string; roles: string[] }): void {
  if (AUTH_MODE !== 'dev') return;
  const current = getDevContext();
  setDevContext({
    tenantId: result.tenantId,
    userId: result.userId,
    roles: result.roles,
    operatorSub: current?.operatorSub,
  });
}
