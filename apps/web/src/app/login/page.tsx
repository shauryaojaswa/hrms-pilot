'use client';
import { useEffect, useState } from 'react';
import { useRouter } from 'next/navigation';
import { AUTH_MODE, setDevContext } from '@/lib/api';
import { beginJoin, beginLogin, fetchSelfSignup } from '@/lib/session.client';
import { Button } from '@/components/ui/Button';
import { Field } from '@/components/ui/Field';

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * THE SIGN-IN PAGE, AND THE WAY IN FOR SOMEONE WHO HAS NO ACCOUNT.
 *
 * An employee with no account is not an error and never sees one: the page
 * says what to do - ask your employer for an invite code, and enter it here
 * - and the code is redeemed by the product's own sign-in flow.
 *
 * THE CODE IS TYPED, NEVER LINKED
 *
 * It goes into a POST body, so it never lands in a URL, in a referrer, in
 * the browser's history or in an access log.
 */
export default function LoginPage() {
  const router = useRouter();
  const [tenantId, setTenantId] = useState('');
  const [userId, setUserId] = useState('');
  const [roles, setRoles] = useState('hr.view,hr.write,payroll.view,payroll.run,payroll.approve');
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const [code, setCode] = useState('');
  const [joining, setJoining] = useState(false);
  const [guidance, setGuidance] = useState<string[] | null>(null);

  useEffect(() => {
    if (AUTH_MODE !== 'jwt') return;
    fetchSelfSignup()
      .then((info) => setGuidance(info.instructions ?? null))
      .catch(() => setGuidance(null));
  }, []);

  const submitDev = (e: React.FormEvent) => {
    e.preventDefault();
    setError(null);
    if (!UUID_RE.test(tenantId)) { setError('Tenant ID must be a UUID'); return; }
    if (!UUID_RE.test(userId)) { setError('User ID must be a UUID'); return; }
    setDevContext({ tenantId, userId, roles: roles.split(',').map((r) => r.trim()).filter(Boolean) });
    router.push('/');
  };

  const continueWork = async () => {
    setError(null);
    setLoading(true);
    try {
      await beginLogin();
    } catch (e) {
      setError(e instanceof Error ? e.message : 'login failed');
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
      setError(err instanceof Error ? err.message : 'the invite could not be redeemed');
      setJoining(false);
    }
  };

  return (
    <div className="min-h-screen flex items-center justify-center p-4">
      <div className="w-full max-w-md card p-6">
        <h1 className="text-lg font-semibold">Sign in</h1>
        <p className="text-xs text-[var(--muted)] mt-1">
          {AUTH_MODE === 'dev'
            ? 'Dev mode: provide tenant and user IDs. Cognito replaces this in production.'
            : 'Continue with your work account.'}
        </p>
        {AUTH_MODE === 'dev' ? (
          <form onSubmit={submitDev} className="mt-4">
            <Field label="Tenant UUID" value={tenantId} onChange={(e) => setTenantId(e.target.value)} placeholder="00000000-0000-0000-0000-000000000000" />
            <Field label="User UUID" value={userId} onChange={(e) => setUserId(e.target.value)} placeholder="00000000-0000-0000-0000-000000000000" />
            <Field label="Roles (comma separated)" value={roles} onChange={(e) => setRoles(e.target.value)} />
            {error && <p className="text-xs text-[var(--danger)] mb-3">{error}</p>}
            <Button type="submit" className="w-full">Sign in (dev)</Button>
          </form>
        ) : (
          <div className="mt-4">
            {error && <p className="text-xs text-[var(--danger)] mb-3">{error}</p>}
            <Button type="button" className="w-full" onClick={continueWork} disabled={loading}>
              {loading ? 'Redirecting…' : 'Continue with your work account'}
            </Button>
          </div>
        )}

        {/* THE WAY IN FOR SOMEONE WHO HAS NO ACCOUNT YET. */}
        {AUTH_MODE === 'jwt' && (
          <div className="mt-6 border-t pt-4">
            <h2 className="text-sm font-semibold">New here?</h2>
            <p className="text-xs text-[var(--muted)] mt-1">
              Ask your employer for an invite code. It is a single-use code that expires, and it
              links your account to your employee record - so you do not have to name yourself.
            </p>
            {guidance && guidance.length > 0 && (
              <ul className="mt-2 list-disc pl-4 text-xs text-[var(--muted)] space-y-0.5">
                {guidance.map((line) => (
                  <li key={line}>{line}</li>
                ))}
              </ul>
            )}
            <form onSubmit={redeemInvite} className="mt-3">
              <Field
                label="Invite code"
                value={code}
                onChange={(e) => setCode(e.target.value)}
                placeholder="ABCD-EFGH-JKLM-NPQR-STUV"
                autoComplete="one-time-code"
              />
              <Button type="submit" className="w-full" loading={joining} disabled={joining || code.trim().length === 0}>
                {joining ? 'Redeeming…' : 'Redeem my invite code'}
              </Button>
            </form>
            <p className="mt-2 text-xs text-[var(--muted)]">
              If your employer has not enabled self sign-up, ask them to create your account for
              you - the sign-in account is created by your employer&apos;s sign-in provider, not by
              this product.
            </p>
          </div>
        )}
      </div>
    </div>
  );
}
