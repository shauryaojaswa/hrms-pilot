/**
 * How the session cookies are written.
 *
 * Shared by the sign-in entry point and the invite redemption entry point,
 * because the two MUST agree: a cookie that one of them writes as `Secure`
 * and the other does not is a cookie that works in one browser and silently
 * fails in another.
 *
 * THE SECURE FLAG FOLLOWS THE CONNECTION, AND PRODUCTION IS ALWAYS SECURE
 *
 * The deployed stack terminates TLS at the load balancer, so the request that
 * sets the cookie arrives with `X-Forwarded-Proto: https` and the cookie IS
 * Secure. A local stack without a TLS terminator speaks plain HTTP, and a
 * browser DROPS a Secure cookie over plain HTTP - so outside production the
 * flag follows the connection, and the local sign-in flow can be run for real.
 *
 * Inside production it is always on. There is no configuration that can
 * weaken it: the alternative - believing a request's own claim to be secure
 * - is the mistake this guard exists to prevent.
 */
import type { Request } from 'express';
import { loadConfig } from '../config.js';

/** Whether the cookie may be marked `Secure`. */
export function isSecureRequest(request?: Request): boolean {
  if (loadConfig().authMode !== 'jwt') return false;
  const production =
    process.env.NODE_ENV === 'production' || process.env.DEPLOYMENT === 'production';
  if (production) return true;
  // `req.secure` honours the trusted proxy hop (common/proxy.ts), so it is
  // the address the browser actually used.
  return request?.secure === true;
}

/** The parent domain the session cookie is shared on, if any. */
export function cookieDomain(): string | null {
  const raw = process.env.COOKIE_DOMAIN;
  return raw && raw.length > 0 ? raw : null;
}
