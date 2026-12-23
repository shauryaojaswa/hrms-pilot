/**
 * The API client.
 *
 * Money arrives as a decimal string of paise and leaves as the same — a JSON
 * number cannot carry paise exactly, so nothing here ever converts to a float.
 */

import { isPublicPath } from './public-paths';

export const API_BASE =
  process.env.NEXT_PUBLIC_API_BASE_URL ?? 'http://localhost:3000';

export const AUTH_MODE =
  (process.env.NEXT_PUBLIC_AUTH_MODE ?? 'dev') === 'dev' ? 'dev' : 'jwt';

const DEV_TENANT_KEY = 'hrms.dev.tenantId';
const DEV_USER_KEY = 'hrms.dev.userId';
const DEV_ROLES_KEY = 'hrms.dev.roles';
const DEV_OPERATOR_KEY = 'hrms.dev.operatorSub';

export interface DevContext {
  tenantId: string;
  userId: string;
  roles: string[];
  /**
   * The platform operator's subject, when this identity is an operator's.
   *
   * It is OPTIONAL on purpose: an ordinary tenant user has no operator
   * subject, and a caller that writes a three-field context must keep
   * working exactly as it did before operators existed.
   */
  operatorSub?: string;
}

export function getDevContext(): DevContext | null {
  if (typeof window === 'undefined') return null;
  const tenantId = window.localStorage.getItem(DEV_TENANT_KEY);
  const userId = window.localStorage.getItem(DEV_USER_KEY);
  const rolesRaw = window.localStorage.getItem(DEV_ROLES_KEY);
  if (!tenantId || !userId) return null;
  const roles = rolesRaw ? rolesRaw.split(',').map((r) => r.trim()).filter(Boolean) : [];
  // An absent operator subject is undefined, never a broken context: the
  // tenant and the user are still there, and the browser is simply not an
  // operator's.
  const operatorSub = window.localStorage.getItem(DEV_OPERATOR_KEY) ?? undefined;
  return { tenantId, userId, roles, operatorSub };
}

export function setDevContext(ctx: DevContext): void {
  if (typeof window === 'undefined') return;
  window.localStorage.setItem(DEV_TENANT_KEY, ctx.tenantId);
  window.localStorage.setItem(DEV_USER_KEY, ctx.userId);
  window.localStorage.setItem(DEV_ROLES_KEY, ctx.roles.join(','));
  if (ctx.operatorSub) window.localStorage.setItem(DEV_OPERATOR_KEY, ctx.operatorSub);
  else window.localStorage.removeItem(DEV_OPERATOR_KEY);
}

export function clearDevContext(): void {
  if (typeof window === 'undefined') return;
  window.localStorage.removeItem(DEV_TENANT_KEY);
  window.localStorage.removeItem(DEV_USER_KEY);
  window.localStorage.removeItem(DEV_ROLES_KEY);
  window.localStorage.removeItem(DEV_OPERATOR_KEY);
}

/**
 * Whether this browser may call the API.
 *
 * In dev mode that is the dev context in localStorage. In jwt mode the
 * browser holds NO token at all: the session lives in an HttpOnly cookie
 * that JavaScript cannot read, so the API is the only authority - a request
 * without a valid cookie is simply refused with a 401.
 */
export function isAuthenticated(): boolean {
  if (AUTH_MODE === 'dev') return getDevContext() !== null;
  return true;
}

export class ApiError extends Error {
  constructor(
    readonly status: number,
    message: string,
    readonly code?: string,
  ) {
    super(message);
    this.name = 'ApiError';
  }
}

/**
 * Dev mode proves the caller with headers. Jwt mode proves nothing in the
 * browser: the session cookie is HttpOnly and travels with the request on
 * its own. There is no bearer token in localStorage - a token there is
 * readable by any script on the page.
 *
 * The operator subject travels with them: an operator is not a tenant user
 * until it enters a company, so the platform surface is proved by
 * `x-operator-sub` and by nothing else.
 */
export function authHeaders(headers: Headers): void {
  if (AUTH_MODE !== 'dev') return;
  const ctx = getDevContext();
  if (!ctx) return;
  headers.set('x-tenant-id', ctx.tenantId);
  headers.set('x-user-id', ctx.userId);
  headers.set('x-roles', ctx.roles.join(','));
  if (ctx.operatorSub) headers.set('x-operator-sub', ctx.operatorSub);
}

/** The session cookie only travels when the request asks for credentials. */
function credentials(): RequestCredentials {
  return AUTH_MODE === 'dev' ? 'omit' : 'include';
}

async function request<T>(path: string, init: RequestInit = {}): Promise<T> {
  const headers = new Headers(init.headers);
  headers.set('content-type', 'application/json');
  authHeaders(headers);

  const response = await fetch(`${API_BASE}${path}`, {
    ...init,
    headers,
    credentials: credentials(),
  });
  const text = await response.text();
  const body = text.length > 0 ? (JSON.parse(text) as unknown) : null;
  if (!response.ok) {
    // A 401 on a PROTECTED page means the session is gone or expired, and the
    // only honest thing is to send the reader back to sign in.
    //
    // A 401 on a PUBLIC page means something else entirely: the page asked a
    // question a signed-out visitor cannot answer (the tenant's branding, the
    // self-signup switch). Redirecting from there sends the page back to
    // ITSELF, and the page loads again, asks again, and is refused again. That
    // loop is what the app looked like before this line: it navigated to
    // /login 885 times in one drive and fetched branding 431 times, until the
    // rate limiter answered 429 and even the sign-in button went quiet.
    //
    // So: only redirect from a protected route.
    if (
      response.status === 401 &&
      AUTH_MODE === 'jwt' &&
      typeof window !== 'undefined' &&
      !isPublicPath(window.location.pathname)
    ) {
      window.location.href = '/login';
    }
    const payload = body as { error?: string; message?: string; code?: string; statusCode?: number } | null;
    throw new ApiError(
      response.status,
      payload?.message ?? payload?.error ?? `request failed (${response.status})`,
      payload?.code,
    );
  }
  return body as T;
}

export const api = {
  get: <T>(path: string) => request<T>(path),
  /**
   * POST, with optional extra headers.
   *
   * The headers exist for ONE reason: an `Idempotency-Key`. A retryable
   * mutation that the API can replay is only replayable if the caller sends a
   * key, and until now the browser had no way to send one - so a double-click
   * on a bulk approve was stopped only by the button's loading state and by the
   * API's own "not pending any more" check. Both are real, and neither is the
   * guarantee the endpoint offers an API client.
   */
  post: <T>(path: string, body?: unknown, headers?: Record<string, string>) =>
    request<T>(path, {
      method: 'POST',
      body: body === undefined ? undefined : JSON.stringify(body),
      headers,
    }),
  patch: <T>(path: string, body?: unknown, headers?: Record<string, string>) =>
    request<T>(path, {
      method: 'PATCH',
      body: body === undefined ? undefined : JSON.stringify(body),
      headers,
    }),
  del: <T>(path: string, headers?: Record<string, string>) =>
    request<T>(path, { method: 'DELETE', headers }),
  upload: async <T>(path: string, form: FormData): Promise<T> => {
    const headers = new Headers();
    authHeaders(headers);
    const response = await fetch(`${API_BASE}${path}`, {
      method: 'POST',
      body: form,
      headers,
      credentials: credentials(),
    });
    const text = await response.text();
    const body = text.length > 0 ? (JSON.parse(text) as unknown) : null;
    if (!response.ok) {
      const payload = body as { error?: string; message?: string; code?: string } | null;
      throw new ApiError(response.status, payload?.message ?? payload?.error ?? `upload failed (${response.status})`, payload?.code);
    }
    return body as T;
  },
  /**
   * Download a file the API returns as bytes.
   *
   * The statutory files that are workbooks are not JSON: they are the file
   * itself, with its name in the content-disposition header.
   */
  download: async (path: string): Promise<{ blob: Blob; filename: string }> => {
    const headers = new Headers();
    authHeaders(headers);
    const response = await fetch(`${API_BASE}${path}`, {
      headers,
      credentials: credentials(),
    });
    if (!response.ok) {
      const text = await response.text();
      let payload: { error?: string; message?: string; code?: string } | null = null;
      try {
        payload = text.length > 0 ? JSON.parse(text) : null;
      } catch {
        payload = null;
      }
      throw new ApiError(
        response.status,
        payload?.message ?? payload?.error ?? `download failed (${response.status})`,
        payload?.code,
      );
    }
    const disposition = response.headers.get('content-disposition') ?? '';
    const filename = /filename="([^"]+)"/.exec(disposition)?.[1] ?? 'download';
    return { blob: await response.blob(), filename };
  },
};

export interface ListResponse<T> {
  items: T[];
  total: number;
  page: number;
  pageSize: number;
}