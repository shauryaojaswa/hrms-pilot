// Server-side session helpers for the Next.js app.
// The session itself lives in an HttpOnly cookie set by the API; this module
// only exposes constants and a tiny reader used by server components.
export const SESSION_COOKIE_NAME = 'hrms_session';

export function hasSessionCookie(cookieHeader: string | null | undefined): boolean {
  if (!cookieHeader) return false;
  return cookieHeader.split(';').some((c) => c.trim().startsWith(`${SESSION_COOKIE_NAME}=`));
}
