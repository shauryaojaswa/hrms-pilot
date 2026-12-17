'use client';
import { useEffect, useState } from 'react';
import { useRouter } from 'next/navigation';
import { fetchMe } from '@/lib/session.client';

export default function AuthCallbackPage() {
  const router = useRouter();
  const [info, setInfo] = useState<{ tenantId: string; userId: string; roles: string[] } | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    fetchMe()
      .then((m) => {
        if (!m) { router.replace('/login'); return; }
        setInfo(m);
        setTimeout(() => router.replace('/'), 1200);
      })
      .catch((e) => setError(e instanceof Error ? e.message : 'failed'));
  }, [router]);

  return (
    <div className="min-h-screen flex items-center justify-center p-4">
      <div className="w-full max-w-md card p-6">
        <h1 className="text-lg font-semibold">Signed in</h1>
        {error && <p className="text-xs text-[var(--danger)] mt-2">{error}</p>}
        {info ? (
          <div className="mt-3 text-sm">
            <p>Tenant: <span className="font-mono">{info.tenantId}</span></p>
            <p>User: <span className="font-mono">{info.userId}</span></p>
            <p>Roles: {info.roles.join(', ') || '—'}</p>
            <p className="text-xs text-[var(--muted)] mt-2">Redirecting…</p>
          </div>
        ) : (
          <p className="text-xs text-[var(--muted)] mt-2">Verifying session…</p>
        )}
      </div>
    </div>
  );
}
