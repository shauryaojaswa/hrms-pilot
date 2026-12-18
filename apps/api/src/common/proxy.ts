import type { INestApplication } from '@nestjs/common';

/**
 * Trust ONE proxy hop, so `req.ip` is the address the load balancer saw.
 *
 * The API's security group accepts connections from the ALB and nothing else,
 * so every request arrives through it - and the socket's address is the ALB's,
 * not the client's. Without this, the sign-in rate limit keys on the load
 * balancer: ONE client's credential-stuffing flood would then throttle EVERY
 * client's sign-in, and "60 a minute" would be the whole product's budget
 * rather than one person's.
 *
 * One hop, not `true`: the ALB appends the address it saw to
 * X-Forwarded-For, so the rightmost entry is the real client and anything a
 * client put in the header itself is ignored. A client cannot spoof its way
 * into someone else's bucket.
 *
 * It is set here rather than inline in `main.ts` so the tests can prove the
 * same behaviour the deployed API has.
 */
export function trustOneProxyHop(app: INestApplication): void {
  const instance = app.getHttpAdapter()?.getInstance?.();
  if (instance && typeof instance.set === 'function') {
    instance.set('trust proxy', 1);
  }
}
