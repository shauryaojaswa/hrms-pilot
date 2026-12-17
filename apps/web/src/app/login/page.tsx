'use client';
import { useState } from 'react';
import { useRouter } from 'next/navigation';
import { AUTH_MODE, setDevContext } from '@/lib/api';
import { beginLogin } from '@/lib/session.client';
import { Button } from '@/components/ui/Button';
import { Field } from '@/components/ui/Field';

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export default function LoginPage() {
  const router = useRouter();
  const [tenantId, setTenantId] = useState('');
  const [userId, setUserId] = useState('');
  const [roles, setRoles] = useState('hr.view,hr.write,payroll.view,payroll.run,payroll.approve');
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);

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
      </div>
    </div>
  );
}
