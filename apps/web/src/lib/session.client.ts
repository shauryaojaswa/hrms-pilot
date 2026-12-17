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

export async function fetchMe(): Promise<{ tenantId: string; userId: string; roles: string[] } | null> {
  const res = await fetch(`${API_BASE}/v1/auth/me`, { credentials: 'include' });
  if (res.status === 401) return null;
  if (!res.ok) throw new Error('me failed');
  return res.json();
}

export async function logout(): Promise<void> {
  await fetch(`${API_BASE}/v1/auth/logout`, { method: 'POST', credentials: 'include' });
}
