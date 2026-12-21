'use client';
import { useEffect, useState } from 'react';
import { useRouter, useSearchParams } from 'next/navigation';
import { fetchMe } from '@/lib/session.client';

/**
 * WHAT THE SIGN-IN CAME BACK WITH.
 *
 * The API redirects here after the identity provider answers. When the
 * sign-in was an INVITE REDEMPTION and the redemption was refused, the API
 * says which kind of refusal it was, in a code - and this page says it in
 * words, because the person reading it is an employee who cannot get in.
 */
const REDEMPTION_ERRORS: Record<string, string> = {
  invite_not_valid:
    'That invite code could not be redeemed. It may have expired, already been used, or been ' +
    'typed wrong. Ask your employer for a new one.',
  invite_not_yours:
    'That invite code was issued for a different email address, or your account is already ' +
    'linked to another employee. Ask your employer to sort it out.',
  no_employee_binding:
    'Your account is not linked to an employee record yet. Redeem the invite code your employer ' +
    'gave you, or ask your employer to create your account for you.',
};

export default function AuthCallbackPage() {
  const router = useRouter();
  const params = useSearchParams();
  const [info, setInfo] = useState<{ tenantId: string; userId: string; roles: string[] } | null>(null);
  const [error, setError] = useState<string | null>(null);

  const redemptionError = params?.get('error');

  useEffect(() => {
    if (redemptionError) {
      setError(REDEMPTION_ERRORS[redemptionError] ?? 'The sign-in could not be completed.');
      return;
    }
    fetchMe()
      .then((m) => {
        if (!m) { router.replace('/login'); return; }
        setInfo(m);
        setTimeout(() => router.replace('/'), 1200);
      })
      .catch((e) => setError(e instanceof Error ? e.message : 'failed'));
  }, [router, redemptionError]);

  return (
    <div className="min-h-screen flex items-center justify-center p-4">
      <div className="w-full max-w-md card p-6">
        <h1 className="text-lg font-semibold">{error ? 'Sign-in could not be completed' : 'Signed in'}</h1>
        {error && <p className="text-xs text-[var(--danger)] mt-2">{error}</p>}
        {info ? (
          <div className="mt-3 text-sm">
            <p>Tenant: <span className="font-mono">{info.tenantId}</span></p>
            <p>User: <span className="font-mono">{info.userId}</span></p>
            <p>Roles: {info.roles.join(', ') || '—'}</p>
            <p className="text-xs text-[var(--muted)] mt-2">Redirecting…</p>
          </div>
        ) : (
          !error && <p className="text-xs text-[var(--muted)] mt-2">Verifying session…</p>
        )}
      </div>
    </div>
  );
}
