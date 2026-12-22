'use client';

import { useEffect, useState } from 'react';
import Link from 'next/link';
import { useRouter, useSearchParams } from 'next/navigation';
import { fetchMe, type MeResponse } from '@/lib/session.client';
import { Alert } from '@/components/ui/Alert';

/**
 * WHAT THE SIGN-IN CAME BACK WITH.
 *
 * The API redirects here after the identity provider answers. When the
 * sign-in was an INVITE REDEMPTION and the redemption was refused, the API
 * says which kind of refusal it was, in a code - and this page says it in
 * words, because the person reading it is an employee who cannot get in.
 *
 * It names the person, never their tenant id, user id or role codes: those
 * are the product's internals, and an employee has no use for them.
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
  const [info, setInfo] = useState<MeResponse | null>(null);
  const [error, setError] = useState<string | null>(null);

  const redemptionError = params?.get('error');

  useEffect(() => {
    if (redemptionError) {
      setError(REDEMPTION_ERRORS[redemptionError] ?? 'The sign-in could not be completed.');
      return;
    }
    fetchMe()
      .then((me) => {
        if (!me) {
          router.replace('/login');
          return;
        }
        setInfo(me);
        setTimeout(() => router.replace('/'), 1200);
      })
      .catch((e) => setError(e instanceof Error ? e.message : 'The sign-in could not be completed.'));
  }, [router, redemptionError]);

  return (
    <div className="mx-auto flex min-h-[60vh] max-w-md flex-col justify-center py-10">
      <h1 className="text-xl font-semibold">
        {error ? 'Sign-in could not be completed' : 'Signed in'}
      </h1>

      {error ? (
        <div className="mt-4 space-y-4">
          <Alert tone="danger" role="alert">
            {error}
          </Alert>
          <Link
            className="inline-flex min-h-[44px] items-center rounded-lg bg-[var(--accent)] px-4 py-2 text-sm font-medium text-white focus-visible:outline-2 focus-visible:outline-[var(--accent)]"
            href="/login"
          >
            Back to sign in
          </Link>
        </div>
      ) : info ? (
        <div className="mt-3 text-sm">
          <p className="font-medium">{info.fullName ?? 'You are signed in'}</p>
          {info.email && <p className="text-[var(--muted)]">{info.email}</p>}
          <p className="mt-3 text-xs text-[var(--muted)]">Taking you to your home page…</p>
        </div>
      ) : (
        <p className="mt-2 text-xs text-[var(--muted)]">Checking your session…</p>
      )}
    </div>
  );
}
