'use client';

import { useEffect, useState } from 'react';
import Link from 'next/link';
import { usePathname } from 'next/navigation';
import { Select } from '@/components/ui/Select';
import { useToast } from '@/hooks/useToast';
import { isPublicPath } from '@/lib/public-paths';
import {
  applyDevIdentity,
  fetchTenants,
  switchTenant,
  type TenantSummary,
} from '@/lib/session.client';

/**
 * THE COMPANY CONTROL.
 *
 * One person may hold a seat in several companies - a platform operator
 * administers them all from one login - and the company they are IN is the
 * context every screen on this product is drawn in. So the control sits in
 * the top bar, beside the account menu, and it names the company: a person
 * reading "Acme Pvt Ltd" knows whose payroll they are looking at, and a
 * person reading a uuid knows nothing at all.
 *
 * Three rules, and each of them exists because the alternative was tried:
 *
 *  1. The control appears ONLY when there is something to switch TO. One
 *     company needs no switcher: the brand mark already says which company
 *     this is, and a dropdown with one option is a control that lies about
 *     being a control.
 *
 *  2. A switch is a FULL RELOAD. The server re-binds the session, and no
 *     client-side cache exists here that a reload would not also drop - so
 *     the honest thing is to reload the page and let every component mount
 *     again inside the new company. A router.push would leave the old
 *     company's data on screen for a frame.
 *
 *  3. A failed switch keeps the company it had. The dropdown snaps back to
 *     the company the person is really in, and the reason is said out loud.
 */
export function CompanySwitcher() {
  const pathname = usePathname();
  const toast = useToast();
  const [tenants, setTenants] = useState<TenantSummary[] | null>(null);
  const [operator, setOperator] = useState(false);
  const [current, setCurrent] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    // A public page has no company to switch: it is read by people who are
    // not signed in, and the question "which companies may this person
    // enter?" is not one they can answer. Asking anyway would earn a 401
    // on every public page.
    if (isPublicPath(pathname)) return;
    let cancelled = false;
    fetchTenants()
      .then((body) => {
        if (cancelled || !body) return;
        setTenants(body.tenants ?? []);
        setOperator(body.operator === true);
        setCurrent(body.current);
      })
      .catch(() => {
        // The list could not be read: no switcher. The brand mark still shows
        // the company, and a control that cannot work must not be offered.
      });
    return () => {
      cancelled = true;
    };
  }, [pathname]);

  const list = tenants ?? [];
  const canSwitch = list.length > 1;

  // Nothing to offer: one company and no operator's powers.
  if (!canSwitch && !operator) return null;

  const choose = async (tenantId: string) => {
    if (!tenantId || tenantId === current) return;
    setError(null);
    setBusy(true);
    try {
      const result = await switchTenant(tenantId);
      // Dev mode has no cookie: the browser writes the identity the API
      // handed back. Jwt mode has nothing to write - the new session cookie
      // is already set - and the reload below picks it up.
      applyDevIdentity(result);
      window.location.assign('/');
    } catch (reason: unknown) {
      const message =
        reason instanceof Error ? reason.message : 'The company could not be switched.';
      setBusy(false);
      setError(message);
      toast.push(message, 'error');
    }
  };

  return (
    <div className="flex items-center gap-2">
      {canSwitch ? (
        // The dropdown is hidden on a phone, the way the period picker is:
        // the top bar has room for the account and the brand, and not for a
        // third control. A phone operator still reaches everything through
        // "Manage companies" - the list, the switch, and the form to add one.
        <div className="hidden sm:block">
          <Select
            id="company-switcher"
            // The accessible name, and nothing else: the top bar shows the
            // company's NAME, and a visible label above it would make the
            // bar a storey taller for a word the value already says.
            aria-label="Company"
            className="max-w-[12rem]"
            value={current}
            disabled={busy}
            onChange={(event) => void choose(event.target.value)}
            options={list.map((tenant) => ({
              value: tenant.tenantId,
              label: tenant.tenantName || 'Unnamed company',
            }))}
          />
        </div>
      ) : null}
      {operator ? (
        <Link
          href="/companies"
          className="rounded-md px-2 py-1.5 text-sm text-[var(--muted)] hover:text-[var(--text)] hover:underline focus-visible:outline-2 focus-visible:outline-[var(--accent)]"
        >
          Manage companies
        </Link>
      ) : null}
      {error ? (
        <p
          role="alert"
          title={error}
          className="max-w-[16rem] truncate text-xs text-[var(--danger)]"
        >
          {error}
        </p>
      ) : null}
    </div>
  );
}
