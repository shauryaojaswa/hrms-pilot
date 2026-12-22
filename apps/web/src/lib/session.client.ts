'use client';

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
