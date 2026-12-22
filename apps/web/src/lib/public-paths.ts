/**
 * The pages that exist OUTSIDE the signed-in product.
 *
 * This list was in two places, and the two being in step mattered more than it
 * looked: the client's request wrapper redirects to /login on a 401, and on a
 * public page a 401 is NOT "your session expired" - it is a page asking a
 * question a signed-out visitor cannot answer. Redirecting from there sent the
 * page back to itself, endlessly: the app navigated to /login 885 times in one
 * 15-route drive and asked for /v1/branding 431 times, until the rate limiter
 * refused it and even the sign-in button went quiet.
 *
 * So the list lives here, once, and both the shell and the request wrapper use
 * it. Keep them in step; there is deliberately no second copy.
 */
export const PUBLIC_PATHS = ['/login', '/auth/callback', '/about', '/contact', '/privacy'] as const;

/** Whether a pathname is one of the public pages. */
export function isPublicPath(pathname: string | null | undefined): boolean {
  if (!pathname) return false;
  return (PUBLIC_PATHS as readonly string[]).includes(pathname);
}
