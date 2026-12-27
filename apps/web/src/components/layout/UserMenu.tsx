'use client';
import { useEffect, useState } from 'react';
import { useRouter } from 'next/navigation';
import { LogOut, User as UserIcon } from 'lucide-react';
import { AUTH_MODE, clearDevContext } from '@/lib/api';
import { logout } from '@/lib/session.client';
import { useDevContext } from '@/hooks/useDevContext';
import { roleLabel } from './nav';
import { useSession } from './SessionContext';

/**
 * The account control, in both shells.
 *
 * It replaces a bare "Signed in" label and a "Sign out" link: a person needs
 * to see WHO they are signed in as (a shared payroll desk has several), and
 * what role the product believes they hold - the same roles the navigation
 * filtered on and the API enforces.
 */
export function UserMenu() {
  const router = useRouter();
  const { session } = useSession();
  const dev = useDevContext();
  const [open, setOpen] = useState(false);

  useEffect(() => {
    if (!open) return;
    const onKey = (event: KeyboardEvent) => {
      if (event.key === 'Escape') setOpen(false);
    };
    document.addEventListener('keydown', onKey);
    return () => document.removeEventListener('keydown', onKey);
  }, [open]);

  const name = session?.fullName ?? session?.email ?? (dev ? `User ${dev.userId.slice(0, 8)}` : 'Account');
  const roles = session?.roles ?? [];

  const signOut = async () => {
    if (AUTH_MODE === 'jwt') {
      // The session lives on the server: signing out revokes it there, and
      // the API clears the cookie.
      try {
        await logout();
      } catch {
        /* the browser is leaving either way */
      }
    } else {
      clearDevContext();
    }
    router.push('/login');
  };

  return (
    <div className="relative min-w-0 shrink">
      <button
        type="button"
        aria-expanded={open}
        aria-label={`Your account: ${name}`}
        onClick={() => setOpen((value) => !value)}
        className="flex max-w-full min-w-0 items-center gap-2 rounded-md px-2 py-1.5 text-sm hover:bg-[var(--background)] focus-visible:outline-2 focus-visible:outline-[var(--accent)]"
      >
        <UserIcon aria-hidden className="h-4 w-4 shrink-0 text-[var(--muted)]" strokeWidth={1.75} />
        <span className="max-w-[5.5rem] min-w-0 truncate sm:max-w-[10rem]">{name}</span>
      </button>
      {open ? (
        <div className="absolute right-0 z-40 mt-1 w-64 rounded-lg border border-[var(--border)] bg-[var(--surface)] p-3 shadow-lg">
          <p className="truncate text-sm font-medium">{name}</p>
          {session?.email && session.fullName ? (
            <p className="truncate text-xs text-[var(--muted)]">{session.email}</p>
          ) : null}
          <p className="mt-1 text-xs text-[var(--muted)]">
            {roles.length > 0 ? roles.map(roleLabel).join(', ') : 'roles not known to this browser'}
          </p>
          <button
            type="button"
            onClick={signOut}
            className="mt-3 flex w-full items-center gap-2 rounded-md px-2 py-1.5 text-sm hover:bg-[var(--background)] focus-visible:outline-2 focus-visible:outline-[var(--accent)]"
          >
            <LogOut aria-hidden className="h-4 w-4" strokeWidth={1.75} />
            Sign out
          </button>
        </div>
      ) : null}
    </div>
  );
}
