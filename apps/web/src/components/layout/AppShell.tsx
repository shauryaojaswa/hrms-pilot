'use client';
import { useEffect, useState } from 'react';
import { useRouter, usePathname } from 'next/navigation';
import { isAuthenticated, getDevContext, AUTH_MODE } from '@/lib/api';
import { Sidebar } from './Sidebar';
import { TopBar } from './TopBar';
import { ToastProvider } from '@/components/ui/Toast';
import { PeriodContext, periodValue } from './PeriodContext';
import { BrandingProvider, type Branding } from './BrandingContext';

/**
 * The pages that make up the product's public reading surface.
 *
 * Matched exactly, never by prefix: `/privacy` is the public notice while
 * `/privacy/console` is the tenant's own console and belongs inside the
 * signed-in shell. Prefix matching let the console inherit the notice's
 * public status and render with no navigation at all.
 */
const PUBLIC = ['/login', '/about', '/contact', '/privacy'];

export interface AppShellProps {
  children: React.ReactNode;
  /**
   * The branding to draw, when it is already known.
   *
   * The shell loads it itself when it is not given one; a caller that has it
   * (a server render, a test) can hand it over instead.
   */
  branding?: Branding;
}

/**
 * The signed-in shell: sidebar, top bar, period switcher.
 *
 * Whether to draw the chrome is decided HERE, on the client, from the path the
 * browser is on - not from a header set at the edge. Deciding it on the server
 * meant a reader with no JavaScript saw a "Loading" placeholder instead of the
 * page, and the shell could vanish entirely on a client-side navigation,
 * because a client-side route change fetches the payload without the header
 * that decision depended on.
 *
 * The children are always rendered, including during SSR. That is the point:
 * the page's own content must reach a reader that never runs a script.
 */
export function AppShell({ children, branding }: AppShellProps) {
  const router = useRouter();
  const pathname = usePathname();
  const [period, setPeriod] = useState(() => {
    const n = new Date();
    return `${n.getFullYear()}-${String(n.getMonth() + 1).padStart(2, '0')}`;
  });

  const isPublic = PUBLIC.some((p) => pathname === p);

  // The gate is a CLIENT concern: it only exists to send a browser that has no
  // identity back to the sign-in page. It must never suppress what the server
  // rendered, or a reader with no JavaScript sees nothing at all.
  useEffect(() => {
    if (isPublic) return;
    if (!isAuthenticated()) router.replace('/login');
  }, [isPublic, pathname, router]);

  const dev = getDevContext();
  const tenantName = dev ? dev.tenantId : 'Tenant';
  const userName = dev ? dev.userId : AUTH_MODE === 'jwt' ? 'Signed in' : 'User';

  const wrapped = (
    <ToastProvider>
      <PeriodContext.Provider value={periodValue(period, setPeriod)}>
        <BrandingProvider branding={branding}>{children}</BrandingProvider>
      </PeriodContext.Provider>
    </ToastProvider>
  );

  if (isPublic) return wrapped;

  return (
    <ToastProvider>
      <PeriodContext.Provider value={periodValue(period, setPeriod)}>
        <BrandingProvider branding={branding}>
          <div className="min-h-screen flex">
            <Sidebar />
            <div className="flex-1 flex flex-col min-w-0">
              <TopBar tenantName={tenantName} userName={userName} period={period} onPeriodChange={setPeriod} />
              <main className="flex-1 p-4 md:p-6" id="main">{children}</main>
            </div>
          </div>
        </BrandingProvider>
      </PeriodContext.Provider>
    </ToastProvider>
  );
}
