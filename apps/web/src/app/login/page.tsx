'use client';

import { useState } from 'react';
import Link from 'next/link';
import { useRouter } from 'next/navigation';
import { Receipt, ShieldCheck, UserCheck } from 'lucide-react';
import { AUTH_MODE, setDevContext } from '@/lib/api';
import { beginJoin, beginLogin } from '@/lib/session.client';
import { devSignInLandingPath } from '@/lib/landing';
import { Alert } from '@/components/ui/Alert';
import { Button } from '@/components/ui/Button';
import { Field } from '@/components/ui/Field';
import { BrandMark } from '@/components/layout/BrandMark';
import { useBranding } from '@/components/layout/BrandingContext';

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * WHAT THE PRODUCT PROMISES, in three lines.
 *
 * They are the same three things the rest of the product tries to prove at
 * the moments of doubt - where the data is, who approves a payment, and
 * whether a rupee can be followed - so the sign-in page states them and does
 * not decorate them.
 */
const TRUST = [
  {
    icon: ShieldCheck,
    title: 'Your data stays in India',
    body: 'Payroll records are stored in the Mumbai region and reachable only from inside the deployment.',
  },
  {
    icon: UserCheck,
    title: 'Maker-checker on every payment',
    body: 'The person who runs payroll is not the person who approves it.',
  },
  {
    icon: Receipt,
    title: 'Every rupee traceable',
    body: 'Each run is computed from a frozen snapshot, and the audit trail is hash-chained.',
  },
];

/**
 * THE SIGN-IN PAGE, AND THE WAY IN FOR SOMEONE WHO HAS NO ACCOUNT.
 *
 * Two layouts of one page: on a wide screen the promise on the left and the
 * form on the right; on a phone the form alone, because a person signing in
 * from a phone wants the field, not the poster.
 *
 * An employee with no account is not an error and never sees one: the page
 * says what to do - ask your employer for an invite code, and enter it here -
 * and the code is redeemed by the product's own sign-in flow.
 *
 * THE CODE IS TYPED, NEVER LINKED
 *
 * It goes into a POST body, so it never lands in a URL, in a referrer, in the
 * browser's history or in an access log.
 */
export default function LoginPage() {
  const router = useRouter();
  const branding = useBranding();
  const [tenantId, setTenantId] = useState('');
  const [userId, setUserId] = useState('');
  const [roles, setRoles] = useState('hr.view,hr.write,payroll.view,payroll.run,payroll.approve');
  const [operatorSub, setOperatorSub] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const [code, setCode] = useState('');
  const [joining, setJoining] = useState(false);

  const submitDev = (e: React.FormEvent) => {
    e.preventDefault();
    setError(null);
    if (!UUID_RE.test(tenantId)) {
      setError('Tenant ID must be a UUID');
      return;
    }
    if (!UUID_RE.test(userId)) {
      setError('User ID must be a UUID');
      return;
    }
    const parsedRoles = roles.split(',').map((r) => r.trim()).filter(Boolean);
    setDevContext({
      tenantId,
      userId,
      roles: parsedRoles,
      // A platform operator signs in with the subject it signs in WITH; an
      // ordinary tenant user has none, and the context stays a three-field
      // one exactly as it was before operators existed.
      operatorSub: operatorSub.trim() || undefined,
    });
    router.push(devSignInLandingPath({ roles: parsedRoles, operatorSub }));
  };

  const continueWork = async () => {
    setError(null);
    setLoading(true);
    try {
      await beginLogin();
    } catch (e) {
      setError(e instanceof Error ? e.message : 'The sign-in could not be started.');
      setLoading(false);
    }
  };

  const redeemInvite = async (e: React.FormEvent) => {
    e.preventDefault();
    setError(null);
    setJoining(true);
    try {
      await beginJoin(code.trim());
    } catch (err) {
      setError(err instanceof Error ? err.message : 'The invite could not be redeemed.');
      setJoining(false);
    }
  };

  return (
    // The page's landmark: one <main>, and the brand panel beside it is a
    // complementary landmark. Without them axe says the document has no main
    // landmark and that content sits outside any landmark - which is true
    // for a screen reader navigating by region.
    <main className="grid min-h-screen lg:grid-cols-2">
      {/* The promise, on a wide screen. */}
      <aside className="hidden flex-col justify-between border-r border-[var(--border)] bg-[var(--surface)] p-10 lg:flex">
        <BrandMark />
        <div className="max-w-md">
          <p className="text-xs font-medium uppercase tracking-wide text-[var(--muted)]">
            Payroll and HR for Indian teams
          </p>
          <p className="mt-3 text-2xl font-semibold leading-snug">
            Your pay, your letters and your documents - in one calm place.
          </p>
          <ul className="mt-8 space-y-5">
            {TRUST.map((item) => {
              const Icon = item.icon;
              return (
                <li key={item.title} className="flex items-start gap-3">
                  <span aria-hidden className="mt-0.5 shrink-0 text-[var(--accent)]">
                    <Icon className="h-5 w-5" strokeWidth={1.75} />
                  </span>
                  <span>
                    <span className="block text-sm font-semibold">{item.title}</span>
                    <span className="mt-0.5 block max-w-[46ch] text-xs text-[var(--muted)]">
                      {item.body}
                    </span>
                  </span>
                </li>
              );
            })}
          </ul>
        </div>
        <p className="text-xs text-[var(--muted)]">
          Built for Indian payroll · Data stored in India (Mumbai region)
        </p>
      </aside>

      {/* The form. */}
      <section className="flex flex-col justify-center px-4 py-10 sm:px-8">
        <div className="mx-auto w-full max-w-md">
          <div className="mb-6 lg:hidden">
            <BrandMark />
          </div>

          <div className="card p-6">
            <h1 className="text-xl font-semibold">Sign in</h1>
            {branding.tenantName && branding.tenantName !== 'hrlance' ? (
              <p className="mt-1 text-xs text-[var(--muted)]">Signing in to {branding.tenantName}</p>
            ) : (
              <p className="mt-1 text-sm text-[var(--muted)]">
                Use your work account, or an invite code from your employer.
              </p>
            )}

            {error && (
              <div className="mt-4">
                <Alert tone="danger" role="alert">
                  {error}
                </Alert>
              </div>
            )}

            {AUTH_MODE === 'dev' ? (
              <form onSubmit={submitDev} className="mt-5">
                <p className="mb-3 text-xs text-[var(--muted)]">
                  Local development sign-in. In production this form is replaced by your
                  employer&apos;s sign-in provider.
                </p>
                <Field
                  label="Tenant UUID"
                  value={tenantId}
                  onChange={(e) => setTenantId(e.target.value)}
                  placeholder="00000000-0000-0000-0000-000000000000"
                />
                <Field
                  label="User UUID"
                  value={userId}
                  onChange={(e) => setUserId(e.target.value)}
                  placeholder="00000000-0000-0000-0000-000000000000"
                />
                <Field
                  label="Roles (comma separated)"
                  value={roles}
                  onChange={(e) => setRoles(e.target.value)}
                />
                <Field
                  label="Operator subject (dev)"
                  value={operatorSub}
                  onChange={(e) => setOperatorSub(e.target.value)}
                  placeholder="the subject a platform operator signs in with"
                  hint="Optional. Leave it empty unless this identity is a platform operator's."
                />
                <Button type="submit" className="min-h-[44px] w-full">
                  Sign in (dev)
                </Button>
              </form>
            ) : (
              <div className="mt-5">
                <Button
                  type="button"
                  className="min-h-[44px] w-full"
                  onClick={continueWork}
                  loading={loading}
                >
                  {loading ? 'Taking you to sign-in…' : 'Continue with your work account'}
                </Button>
                <p className="mt-2 text-xs text-[var(--muted)]">
                  You go to your employer&apos;s sign-in page and come back here.
                </p>
              </div>
            )}

            {/* THE WAY IN FOR SOMEONE WHO HAS NO ACCOUNT YET. */}
            {AUTH_MODE === 'jwt' && (
              <div className="mt-6 border-t border-[var(--border)] pt-5">
                <h2 className="text-sm font-semibold">Have an invite code?</h2>
                <p className="mt-1 text-xs text-[var(--muted)]">
                  It is the single-use code your employer gave you: redeeming it links this account
                  to your employee record, so you never have to name yourself. It expires.
                </p>
                <form onSubmit={redeemInvite} className="mt-3">
                  <Field
                    label="Invite code"
                    value={code}
                    onChange={(e) => setCode(e.target.value)}
                    placeholder="ABCD-EFGH-JKLM-NPQR-STUV"
                    autoComplete="one-time-code"
                    className="min-h-[44px]"
                  />
                  <Button
                    type="submit"
                    className="min-h-[44px] w-full"
                    loading={joining}
                    disabled={joining || code.trim().length === 0}
                    disabledReason={
                      code.trim().length === 0
                        ? 'Enter the invite code your employer gave you.'
                        : undefined
                    }
                  >
                    {joining ? 'Redeeming…' : 'Redeem my invite code'}
                  </Button>
                </form>
              </div>
            )}
          </div>

          <p className="mt-6 text-center text-xs text-[var(--muted)]">
            <Link className="underline hover:text-[var(--text)]" href="/about">
              About
            </Link>{' '}
            ·{' '}
            <Link className="underline hover:text-[var(--text)]" href="/contact">
              Contact
            </Link>{' '}
            ·{' '}
            <Link className="underline hover:text-[var(--text)]" href="/privacy">
              Privacy
            </Link>
          </p>
        </div>
      </section>
    </main>
  );
}
