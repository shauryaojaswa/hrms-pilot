import { NextResponse } from 'next/server';
import type { NextRequest } from 'next/server';
import { hasSessionCookie } from './src/lib/session';

const AUTH_MODE =
  (process.env.NEXT_PUBLIC_AUTH_MODE ?? 'dev') === 'dev' ? 'dev' : 'jwt';

export function middleware(request: NextRequest) {
  const { pathname } = request.nextUrl;
  if (
    pathname.startsWith('/login') ||
    pathname.startsWith('/auth') ||
    pathname.startsWith('/_next') ||
    pathname.startsWith('/api')
  ) {
    return NextResponse.next();
  }
  // In dev mode the caller is identified by the dev headers, which the
  // browser holds in localStorage - the server cannot see them, so the
  // middleware has nothing to check. The API still refuses every request
  // that arrives without a tenant context.
  if (AUTH_MODE === 'dev') {
    return NextResponse.next();
  }
  // In jwt mode the session cookie is the proof. It is HttpOnly, so this
  // server-side check sees it in the request headers even though no script
  // can read it.
  const cookie = request.headers.get('cookie');
  if (!hasSessionCookie(cookie)) {
    const url = request.nextUrl.clone();
    url.pathname = '/login';
    return NextResponse.redirect(url);
  }
  return NextResponse.next();
}

export const config = {
  matcher: ['/((?!_next/static|_next/image|favicon.ico).*)'],
};
