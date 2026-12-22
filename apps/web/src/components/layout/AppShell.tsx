'use client';
import { useCallback, useEffect, useState } from 'react';
import { useRouter, usePathname } from 'next/navigation';
import { isAuthenticated } from '@/lib/api';
import { Sidebar } from './Sidebar';
import { TopBar } from './TopBar';
import { EmployeeShell } from './EmployeeShell';
import { SessionProvider } from './SessionContext';
import { ToastProvider } from '@/components/ui/Toast';
import { PeriodContext, periodValue } from './PeriodContext';
import { BrandingProvider, type Branding } from './BrandingContext';
// The public reading surface lives in one place (lib/public-paths) because the
// client's request wrapper needs the SAME list - see the note there. Matched
// exactly, never by prefix: `/privacy` is the public notice while
// `/privacy/console` is the tenant's own console and belongs inside the
// signed-in shell. Prefix matching let the console inherit the notice's
// public status and render with no navigation at all.
import { isPublicPath } from '@/lib/public-paths';
import { shellFor } from './nav';

/** The selected period survives a reload: it is the shell's one piece of state. */
const PERIOD_KEY = 'hrms.period';

function thisMonth(): string {
  const now = new Date();
  return `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}`;
}

export interface AppShellProps {
  children: React.ReactNode;
  /**
   * The branding to draw, when it is already known.
   *
   * The shell loads it itself when it is not given one; a caller that has it
   * (a server render, a test) can hand it over instead.
   */
  branding?: Branding;
  /**
   * Whether the reader has a session. The server is the only one who knows
   * (the cookie is HttpOnly), so it is passed in. Without one the shell draws
   * no signed-in chrome - no fake sidebar with placeholder identity.
   */
  signedIn?: boolean;
}

/**
 * The signed-in shell - two of them, chosen by the route.
 *
 * An administrator gets the month-centric control room (sidebar, one period
 * control); an employee gets their own shell with no administrator link in it.
 * Both share the same providers, so branding, the period and the session are
 * read the same way in both.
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
export function AppShell({ children, branding, signedIn = true }: AppShellProps) {
  const router = useRouter();
  const pathname = usePathname();
  const [period, setPeriodState] = useState(thisMonth);

  // Read the stored period after mount, not during render: the server has no
  // localStorage, and rendering a different value on the first client pass
  // would be a hydration mismatch.
  useEffect(() => {
    const stored = window.localStorage.getItem(PERIOD_KEY);
    if (stored && /^\d{4}-\d{2}$/.test(stored)) setPeriodState(stored);
  }, []);

  const setPeriod = useCallback((value: string) => {
    setPeriodState(value);
    window.localStorage.setItem(PERIOD_KEY, value);
  }, []);

  const isPublic = isPublicPath(pathname);

  // The gate is a CLIENT concern: it only exists to send a browser that has no
  // identity back to the sign-in page. It must never suppress what the server
  // rendered, or a reader with no JavaScript sees nothing at all.
  useEffect(() => {
    if (isPublic) return;
    if (!isAuthenticated()) router.replace('/login');
  }, [isPublic, pathname, router]);

  const wrapped = (
    <ToastProvider>
      <SessionProvider signedIn={signedIn}>
        <PeriodContext.Provider value={periodValue(period, setPeriod)}>
          <BrandingProvider branding={branding}>{children}</BrandingProvider>
        </PeriodContext.Provider>
      </SessionProvider>
    </ToastProvider>
  );

  if (isPublic) return wrapped;
  // No session: give the page its own space instead of a signed-in frame with
  // "Tenant"/"User" placeholders around it. The route still redirects to the
  // sign-in page once the client runs.
  if (!signedIn) return wrapped;

  if (shellFor(pathname) === 'employee') {
    return (
      <ToastProvider>
        <SessionProvider signedIn={signedIn}>
          <PeriodContext.Provider value={periodValue(period, setPeriod)}>
            <BrandingProvider branding={branding}>
              <EmployeeShell>{children}</EmployeeShell>
            </BrandingProvider>
          </PeriodContext.Provider>
        </SessionProvider>
      </ToastProvider>
    );
  }

  return (
    <ToastProvider>
      <SessionProvider signedIn={signedIn}>
        <PeriodContext.Provider value={periodValue(period, setPeriod)}>
          <BrandingProvider branding={branding}>
            <div className="flex min-h-screen">
              {/* The first focusable element: the sidebar links should not come
                  before the page content for a keyboard user. */}
              <a
                href="#main"
                className="sr-only focus:not-sr-only focus:fixed focus:left-2 focus:top-2 focus:z-50 focus:rounded-lg focus:bg-[var(--surface)] focus:px-3 focus:py-2 focus:text-sm focus:shadow-lg focus:outline-2 focus:outline-[var(--accent)]"
              >
                Skip to content
              </a>
              <Sidebar />
              <div className="flex min-w-0 flex-1 flex-col">
                <TopBar period={period} onPeriodChange={setPeriod} />
                <main className="flex-1 p-4 md:p-6" id="main">
                  {children}
                </main>
              </div>
            </div>
          </BrandingProvider>
        </PeriodContext.Provider>
      </SessionProvider>
    </ToastProvider>
  );
}
