/**
 * The pre-identity rate limit.
 *
 * This runs BEFORE the body parsers, so a flood of oversized bodies is
 * stopped before 20 MB is read into memory, and before the tenant guard has
 * done any database work.
 *
 * It handles exactly one thing: the SIGN-IN paths, which have no verified
 * identity yet and are the ones worth attacking. Everything else is limited
 * after the tenant guard has resolved a verified identity - see
 * `RateLimitService.checkVerified` - because a limit keyed on a header is not
 * a limit in production.
 *
 * The IP is the socket's address. `X-Forwarded-For` is deliberately NOT
 * trusted: behind the ALB every request would then arrive with the same
 * header and every user would share one bucket.
 */
import type { RequestHandler } from 'express';
import { RateLimitService } from './rate-limit.service.js';
import { log } from '../common/logging.js';

export function rateLimitMiddleware(limiter: RateLimitService): RequestHandler {
  return async (req, res, next) => {
    try {
      const ip = String(req?.ip ?? req?.socket?.remoteAddress ?? 'unknown');
      const decision = await limiter.checkAnonymous(
        ip,
        req?.originalUrl ?? req?.path,
        req?.method,
      );
      if (decision && !decision.allowed) {
        log('warn', 'rate limit exceeded', {
          bucket: decision.bucket,
          limit: decision.limit,
          count: decision.count,
          retryAfter: decision.retryAfterSeconds,
          path: String(req?.path ?? req?.originalUrl ?? ''),
          method: String(req?.method ?? ''),
        });
        res.setHeader('Retry-After', String(decision.retryAfterSeconds));
        res.status(429).json({
          error: 'rate_limit_exceeded',
          bucket: decision.bucket,
          limit: decision.limit,
          retryAfter: decision.retryAfterSeconds,
        });
        return;
      }
      next();
    } catch (error) {
      // The service throws a ServiceUnavailableException when it cannot count;
      // passing it on is the deny-by-default behaviour. A limiter that
      // silently switches itself off under load is not a limiter.
      next(error);
    }
  };
}
