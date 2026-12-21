'use client';
import { useCallback, useEffect, useState } from 'react';
import { useRouter, usePathname } from 'next/navigation';
import { isAuthenticated, AUTH_MODE } from '@/lib/api';
import { useDevContext } from '@/hooks/useDevContext';
import { Sidebar } from './Sidebar';
import { TopBar } from './TopBar';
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

  const dev = useDevContext();
  // The tenant's real name comes from BrandingContext inside TopBar; in dev
  // the identity is a raw uuid, so show a short id rather than all 36 chars.
  const userName = dev
    ? `User ${dev.userId.slice(0, 8)}`
    : AUTH_MODE === 'jwt'
      ? 'Signed in'
      : 'User';

  const wrapped = (
    <ToastProvider>
      <PeriodContext.Provider value={periodValue(period, setPeriod)}>
        <BrandingProvider branding={branding}>{children}</BrandingProvider>
      </PeriodContext.Provider>
    </ToastProvider>
  );

  if (isPublic) return wrapped;
  // No session: give the page its own space instead of a signed-in frame with
  // "Tenant"/"User" placeholders around it. The route still redirects to the
  // sign-in page once the client runs.
  if (!signedIn) return wrapped;

  return (
    <ToastProvider>
      <PeriodContext.Provider value={periodValue(period, setPeriod)}>
        <BrandingProvider branding={branding}>
          <div className="min-h-screen flex">
            {/* The first focusable element: 16 sidebar links should not come
                before the page content for a keyboard user. */}
            <a
              href="#main"
              className="sr-only focus:not-sr-only focus:fixed focus:left-2 focus:top-2 focus:z-50 focus:rounded-lg focus:bg-[var(--surface)] focus:px-3 focus:py-2 focus:text-sm focus:shadow-lg focus:outline-2 focus:outline-[var(--accent)]"
            >
              Skip to content
            </a>
            <Sidebar />
            <div className="flex-1 flex flex-col min-w-0">
              <TopBar userName={userName} period={period} onPeriodChange={setPeriod} />
              <main className="flex-1 p-4 md:p-6" id="main">{children}</main>
            </div>
          </div>
        </BrandingProvider>
      </PeriodContext.Provider>
    </ToastProvider>
  );
}
