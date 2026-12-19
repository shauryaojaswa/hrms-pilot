import { cookies, headers } from 'next/headers';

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

/** Pages that make up the product's public reading surface. */
export const PUBLIC_PATHS = ['/login', '/about', '/contact', '/privacy'];

/**
 * Whether a path is one of those pages.
 *
 * Matched exactly, not by prefix: `/privacy` is the public notice, but
 * `/privacy/console` is the tenant's privacy console and belongs to the
 * signed-in product. Prefix matching would let the console inherit the
 * notice's public status and render as an empty shell to anyone who asked.
 */
export function isPublicPath(pathname: string): boolean {
  return PUBLIC_PATHS.includes(pathname);
}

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
  const hasSession = AUTH_MODE === 'dev' || Boolean(jar.get(SESSION_COOKIE));
  const publicPath = isPublicPath(pathname);
  return {
    pathname,
    hasSession,
    isPublicPath: publicPath,
  };
}
