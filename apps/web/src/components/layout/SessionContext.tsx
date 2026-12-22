'use client';
import { createContext, useContext, useEffect, useState, type ReactNode } from 'react';
import { AUTH_MODE, getDevContext } from '@/lib/api';
import { fetchMe } from '@/lib/session.client';

/**
 * Who the signed-in person is, as the SERVER says.
 *
 * The session cookie is HttpOnly, so the browser cannot read it; before this
 * existed the shell had no roles in JWT mode and drew every administrator
 * link to everybody. The API is still the only authority - this context is
 * presentation - but the direction of failure is now the safe one: a session
 * that cannot be read is anonymous, never "administrator".
 */
export interface SessionInfo {
  tenantId: string;
  userId: string;
  roles: string[];
  email: string | null;
  fullName: string | null;
  employeeId: string | null;
  entityId: string | null;
}

export type SessionState =
  | { status: 'loading'; session: null }
  | { status: 'ready'; session: SessionInfo }
  | { status: 'anonymous'; session: null };

const SessionContext = createContext<SessionState>({ status: 'loading', session: null });

export function SessionProvider({ children, signedIn = true }: { children: ReactNode; signedIn?: boolean }) {
  const [state, setState] = useState<SessionState>({ status: 'loading', session: null });

  useEffect(() => {
    if (!signedIn) {
      setState({ status: 'anonymous', session: null });
      return;
    }
    let alive = true;
    if (AUTH_MODE === 'dev') {
      // Dev-header mode has no cookie to resolve: the identity is the one the
      // sign-in form put in localStorage, and so are the roles.
      const dev = getDevContext();
      setState(
        dev
          ? {
              status: 'ready',
              session: {
                tenantId: dev.tenantId,
                userId: dev.userId,
                roles: dev.roles,
                email: null,
                fullName: null,
                employeeId: null,
                entityId: null,
              },
            }
          : { status: 'anonymous', session: null },
      );
      return;
    }
    fetchMe()
      .then((me) => {
        if (alive) setState(me ? { status: 'ready', session: me } : { status: 'anonymous', session: null });
      })
      .catch(() => {
        if (alive) setState({ status: 'anonymous', session: null });
      });
    return () => {
      alive = false;
    };
  }, [signedIn]);

  return <SessionContext.Provider value={state}>{children}</SessionContext.Provider>;
}

export function useSession(): SessionState {
  return useContext(SessionContext);
}
