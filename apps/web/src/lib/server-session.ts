import { cookies, headers } from 'next/headers';
// The public reading surface is defined ONCE, in lib/public-paths.ts. This
// file used to carry a second copy, and the two being in step is exactly what
// made a redirect loop hard to see: the server and the client disagreed about
// which pages were public, and a 401 on one of them sent the reader back to
// the page they were already on.
import { isPublicPath } from './public-paths';

/**
 * What the server knows about the reader.
 *
 * Two things decide how a page is drawn: whether there is a session, and
 * whether the path is one of the pages that exist outside the signed-in
 * product. Neither can be answered in a client component, because the session
 * cookie is HttpOnly - no script running in the browser can read it. So the
 * answer is computed here, on the server, and handed down.
 *
 * In dev the identity lives in localStorage and no server can see it, so the
 * server has to assume a signed-in browser and let the client-side gate do its
 * job. That is why `hasSession` is true whenever AUTH_MODE is dev.
 */
export const AUTH_MODE =
  (process.env.NEXT_PUBLIC_AUTH_MODE ?? 'dev') === 'dev' ? 'dev' : 'jwt';

export const SESSION_COOKIE = 'hrms_session';
export const OPERATOR_COOKIE = 'hrms_operator';

// Re-exported for callers that used to ask this file where the public surface
// is. The definition lives in lib/public-paths.ts.
export { isPublicPath };

export interface SessionState {
  pathname: string;
  hasSession: boolean;
  isPublicPath: boolean;
}

export async function sessionState(): Promise<SessionState> {
  const jar = await cookies();
  const hdrs = await headers();
  // The middleware echoes the request path here. A request that never went
  // through it - a client-side route change fetches the RSC payload directly -
  // simply has no header, so this falls back to the root and the decisions
  // below stay conservative.
  const pathname = hdrs.get('x-pathname') ?? '/';
  // Operator bootstrap cookie lets a new operator with zero companies read
  // `/companies`; the API still enforces operator-only endpoints separately.
  const hasSession =
    AUTH_MODE === 'dev' || Boolean(jar.get(SESSION_COOKIE) || jar.get(OPERATOR_COOKIE));
  const publicPath = isPublicPath(pathname);
  return {
    pathname,
    hasSession,
    isPublicPath: publicPath,
  };
}
