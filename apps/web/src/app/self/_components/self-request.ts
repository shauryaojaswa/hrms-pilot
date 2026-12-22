import { API_BASE, AUTH_MODE, ApiError, getDevContext } from '@/lib/api';

/**
 * A POST that carries an Idempotency-Key.
 *
 * The shared API client (`lib/api.ts`) sends the session the same way but has
 * no way to add a header, and it is outside this lane. This follows its rules
 * exactly - the HttpOnly session cookie in jwt mode, the dev headers in dev
 * mode, credentials included only when there is a cookie to include - and adds
 * the one header the leave endpoint reads. It is not a second API client: it
 * is the same request with one more header.
 */
export async function postJSON<T>(
  path: string,
  body: unknown,
  idempotencyKey?: string,
): Promise<T> {
  const headers = new Headers({ 'content-type': 'application/json' });
  if (idempotencyKey) headers.set('idempotency-key', idempotencyKey);

  if (AUTH_MODE === 'dev') {
    const context = getDevContext();
    if (context) {
      headers.set('x-tenant-id', context.tenantId);
      headers.set('x-user-id', context.userId);
      headers.set('x-roles', context.roles.join(','));
    }
  }

  const response = await fetch(`${API_BASE}${path}`, {
    method: 'POST',
    headers,
    body: JSON.stringify(body),
    credentials: AUTH_MODE === 'dev' ? 'omit' : 'include',
  });
  const text = await response.text();
  const payload = text.length > 0 ? (JSON.parse(text) as any) : null;
  if (!response.ok) {
    throw new ApiError(
      response.status,
      payload?.message ?? payload?.error ?? `request failed (${response.status})`,
      payload?.code,
    );
  }
  return payload as T;
}

/** A fresh idempotency key: a UUID where the browser can make one, a unique string otherwise. */
export function newIdempotencyKey(): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return crypto.randomUUID();
  }
  return `self-${Date.now()}-${Math.random().toString(36).slice(2)}`;
}
