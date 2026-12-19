'use client';
import { useEffect, useState } from 'react';
import { useRouter, usePathname } from 'next/navigation';
import { isAuthenticated, getDevContext, AUTH_MODE } from '@/lib/api';
import { Sidebar } from './Sidebar';
import { TopBar } from './TopBar';
import { ToastProvider } from '@/components/ui/Toast';
import { PeriodContext, periodValue } from './PeriodContext';

const PUBLIC = ['/login', '/about', '/contact', '/privacy'];

export interface AppShellProps {
  children: React.ReactNode;
  /**
   * Whether to draw the signed-in chrome (sidebar, top bar, period switcher).
   *
   * The server decides this from the session cookie, because the cookie is
   * HttpOnly and no client component can read it. When there is no session the
   * page must still render its own content - a reader with no JavaScript, or
   * an agent, has to see the real page rather than a "Loading" placeholder.
   */
  chrome?: boolean;
}

export function AppShell({ children, chrome = true }: AppShellProps) {
  const router = useRouter();
  const pathname = usePathname();
  const [ready, setReady] = useState(!chrome);
  const [period, setPeriod] = useState(() => {
    const n = new Date();
    return `${n.getFullYear()}-${String(n.getMonth() + 1).padStart(2, '0')}`;
  });

  useEffect(() => {
    if (!chrome) {
      setReady(true);
      return;
    }
    if (PUBLIC.some((p) => pathname === p || pathname?.startsWith(p + '/'))) {
      setReady(true);
      return;
    }
    if (!isAuthenticated()) {
      router.replace('/login');
      return;
    }
    setReady(true);
  }, [pathname, router, chrome]);

  const dev = getDevContext();
  const tenantName = dev ? dev.tenantId : 'Tenant';
  const userName = dev ? dev.userId : AUTH_MODE === 'jwt' ? 'Signed in' : 'User';

  if (!chrome) {
    // Public reading surface: no sidebar, no top bar - just the page, wrapped
    // in the providers so a shared component that wants a toast or the period
    // context still works.
    return (
      <ToastProvider>
        <PeriodContext.Provider value={periodValue(period, setPeriod)}>
          <div className="min-h-screen">
            <main className="flex-1" id="main">{children}</main>
          </div>
        </PeriodContext.Provider>
      </ToastProvider>
    );
  }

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
