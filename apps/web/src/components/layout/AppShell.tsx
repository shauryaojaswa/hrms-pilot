'use client';
import { useEffect, useState } from 'react';
import { useRouter, usePathname } from 'next/navigation';
import { isAuthenticated, getDevContext, AUTH_MODE } from '@/lib/api';
import { Sidebar } from './Sidebar';
import { TopBar } from './TopBar';
import { ToastProvider } from '@/components/ui/Toast';
import { PeriodContext, periodValue } from './PeriodContext';

const PUBLIC = ['/login'];

export function AppShell({ children }: { children: React.ReactNode }) {
  const router = useRouter();
  const pathname = usePathname();
  const [ready, setReady] = useState(false);
  const [period, setPeriod] = useState(() => {
    const n = new Date();
    return `${n.getFullYear()}-${String(n.getMonth() + 1).padStart(2, '0')}`;
  });

  useEffect(() => {
    if (PUBLIC.some((p) => pathname === p || pathname?.startsWith(p + '/'))) {
      setReady(true);
      return;
    }
    if (!isAuthenticated()) {
      router.replace('/login');
      return;
    }
    setReady(true);
  }, [pathname, router]);

  const dev = getDevContext();
  const tenantName = dev ? dev.tenantId : 'Tenant';
  const userName = dev ? dev.userId : AUTH_MODE === 'jwt' ? 'Signed in' : 'User';

  if (!ready && !PUBLIC.some((p) => pathname === p)) {
    return (
      <div className="min-h-screen flex items-center justify-center text-sm text-[var(--muted)]">Loading…</div>
    );
  }

  if (PUBLIC.some((p) => pathname === p)) {
    return <>{children}</>;
  }

  return (
    <ToastProvider>
      <PeriodContext.Provider value={periodValue(period, setPeriod)}>
        <div className="min-h-screen flex">
          <Sidebar />
          <div className="flex-1 flex flex-col min-w-0">
            <TopBar tenantName={tenantName} userName={userName} period={period} onPeriodChange={setPeriod} />
            <main className="flex-1 p-4 md:p-6" id="main">{children}</main>
          </div>
        </div>
      </PeriodContext.Provider>
    </ToastProvider>
  );
}