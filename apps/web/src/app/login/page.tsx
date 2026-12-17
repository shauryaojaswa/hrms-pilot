'use client';
import { useState } from 'react';
import { useRouter } from 'next/navigation';
import { AUTH_MODE, setToken, setDevContext } from '@/lib/api';
import { Button } from '@/components/ui/Button';
import { Field } from '@/components/ui/Field';

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export default function LoginPage() {
  const router = useRouter();
  const [token, setTokenInput] = useState('');
  const [tenantId, setTenantId] = useState('');
  const [userId, setUserId] = useState('');
  const [roles, setRoles] = useState('hr.view,hr.write,payroll.view,payroll.run,payroll.approve');
  const [error, setError] = useState<string | null>(null);

  const submit = (e: React.FormEvent) => {
    e.preventDefault();
    setError(null);
    if (AUTH_MODE === 'dev') {
      if (!UUID_RE.test(tenantId)) { setError('Tenant ID must be a UUID'); return; }
      if (!UUID_RE.test(userId)) { setError('User ID must be a UUID'); return; }
      setDevContext({ tenantId, userId, roles: roles.split(',').map((r) => r.trim()).filter(Boolean) });
      router.push('/');
      return;
    }
    const trimmed = token.trim();
    if (!trimmed) { setError('Paste a JWT to continue'); return; }
    setToken(trimmed);
    router.push('/');
  };

  return (
    <div className="min-h-screen flex items-center justify-center p-4">
      <div className="w-full max-w-md card p-6">
        <h1 className="text-lg font-semibold">Sign in</h1>
        <p className="text-xs text-[var(--muted)] mt-1">
          {AUTH_MODE === 'dev'
            ? 'Dev mode: provide tenant and user IDs. Cognito replaces this in production.'
            : 'Paste a Cognito JWT. Cognito hosted UI replaces this in production.'}
        </p>
        <form onSubmit={submit} className="mt-4">
          {AUTH_MODE === 'dev' ? (
            <>
              <Field label="Tenant UUID" value={tenantId} onChange={(e) => setTenantId(e.target.value)} placeholder="00000000-0000-0000-0000-000000000000" />
              <Field label="User UUID" value={userId} onChange={(e) => setUserId(e.target.value)} placeholder="00000000-0000-0000-0000-000000000000" />
              <Field label="Roles (comma separated)" value={roles} onChange={(e) => setRoles(e.target.value)} />
            </>
          ) : (
            <div className="mb-3">
              <label className="label">JWT</label>
              <textarea
                className="input min-h-[120px] font-mono text-xs"
                value={token}
                onChange={(e) => setTokenInput(e.target.value)}
                placeholder="eyJhbGciOi..."
              />
            </div>
          )}
          {error && <p className="text-xs text-[var(--danger)] mb-3">{error}</p>}
          <Button type="submit" className="w-full">Sign in</Button>
        </form>
      </div>
    </div>
  );
}