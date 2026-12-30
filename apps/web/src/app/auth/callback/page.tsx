'use client';

import { useEffect, useState } from 'react';
import Link from 'next/link';
import { useRouter, useSearchParams } from 'next/navigation';
import {
  applyDevIdentity,
  fetchMe,
  fetchTenants,
  switchTenant,
  type MeResponse,
  type TenantSummary,
} from '@/lib/session.client';
import { Alert } from '@/components/ui/Alert';
import { Button } from '@/components/ui/Button';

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
 *
 * AND THE ONE QUESTION A SINGLE COMPANY CANNOT ANSWER.
 *
 * A platform operator holds a seat in SEVERAL companies, and the session
 * it comes back with is bound to one of them. Which one? The person knows:
 * the company they came to work in. So the page asks - by NAME, because a
 * name is what a person recognises and a uuid is not - and the session is
 * re-bound to the company they pick. One company needs no question, so the
 * page behaves exactly as it always did.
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
  company_closed:
    'This company has been closed, so its portal login is no longer available. Contact your ' +
    'platform administrator if you think this is a mistake.',
};

export default function AuthCallbackPage() {
  const router = useRouter();
  const params = useSearchParams();
  const [info, setInfo] = useState<MeResponse | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [companies, setCompanies] = useState<TenantSummary[] | null>(null);
  const [switchError, setSwitchError] = useState<string | null>(null);
  const [switching, setSwitching] = useState<string | null>(null);

  const redemptionError = params?.get('error');

  useEffect(() => {
    if (redemptionError) {
      setError(REDEMPTION_ERRORS[redemptionError] ?? 'The sign-in could not be completed.');
      return;
    }
    fetchMe()
      .then(async (me) => {
        if (!me) {
          router.replace('/login');
          return;
        }
        setInfo(me);
        // The companies this identity may enter. A person who may be in
        // more than one is asked which one to start in; anybody else goes
        // straight on, exactly as before.
        let landingPath = '/';
        try {
          const tenants = await fetchTenants();
          if (tenants && tenants.operator === true && (tenants.tenants?.length ?? 0) > 1) {
            setCompanies(tenants.tenants);
            return;
          }
          // A company-scoped client login (non-operator) whose permissions cover
          // employees but not payroll (e.g. HR Editor: hr.view/hr.write only) is
          // sent straight to /employees: the home dashboard's payroll and audit
          // cards require `payroll.view` and would otherwise render error banners.
          // Master operators keep their existing landing page unchanged.
          if (
            tenants &&
            tenants.operator === false &&
            me.roles.includes('hr.view') &&
            !me.roles.includes('payroll.view')
          ) {
            landingPath = '/employees';
          }
        } catch {
          /* the list could not be read: carry on to the home page */
        }
        setTimeout(() => router.replace(landingPath), 1200);
      })
      .catch((e) => setError(e instanceof Error ? e.message : 'The sign-in could not be completed.'));
  }, [router, redemptionError]);

  const enter = async (company: TenantSummary) => {
    setSwitchError(null);
    setSwitching(company.tenantId);
    try {
      const result = await switchTenant(company.tenantId);
      applyDevIdentity(result);
      router.replace('/');
    } catch (reason: unknown) {
      setSwitchError(
        reason instanceof Error ? reason.message : 'That company could not be entered.',
      );
      setSwitching(null);
    }
  };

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
          {companies ? (
            <div className="mt-4">
              <h2 className="text-sm font-semibold">Which company are you working in?</h2>
              <p className="mt-1 text-xs text-[var(--muted)]">
                You may work in more than one company. The session starts in the one you choose.
              </p>
              {switchError ? (
                <div className="mt-3">
                  <Alert tone="danger" role="alert">
                    {switchError}
                  </Alert>
                </div>
              ) : null}
              <ul className="mt-3 space-y-2">
                {companies.map((company) => (
                  <li key={company.tenantId}>
                    <Button
                      variant="secondary"
                      className="w-full justify-between"
                      loading={switching === company.tenantId}
                      onClick={() => void enter(company)}
                    >
                      {company.tenantName || 'Unnamed company'}
                    </Button>
                  </li>
                ))}
              </ul>
            </div>
          ) : (
            <p className="mt-3 text-xs text-[var(--muted)]">Taking you to your home page…</p>
          )}
        </div>
      ) : (
        <p className="mt-2 text-xs text-[var(--muted)]">Checking your session…</p>
      )}
    </div>
  );
}
