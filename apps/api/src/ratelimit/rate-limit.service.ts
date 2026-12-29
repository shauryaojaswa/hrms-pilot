/**
 * The rate limiter.
 *
 * WHERE the limit is checked matters as much as what the limit is:
 *
 *   - The AUTH bucket (sign-in, session, login) is checked BEFORE the body is
 *     parsed, keyed by IP, because those requests have no verified identity
 *     yet and a credential-stuffing flood must be stopped before it can cost
 *     anything.
 *   - Every other bucket is checked AFTER the tenant guard has resolved a
 *     VERIFIED identity, keyed by tenant + user, because that is the only key
 *     the system may trust. A limit keyed on a header is not a limit in
 *     production: `x-tenant-id` is a development convenience and is ignored in
 *     jwt mode, so a header-keyed limiter silently degrades to "per IP" for
 *     exactly the production traffic it was meant to protect.
 *
 * The counters live in Postgres because the job queue already does, and a new
 * paid service (Redis, Kafka) is not allowed without a measured trigger. Two
 * API tasks behind the load balancer therefore share one set of counters.
 *
 * DENY BY DEFAULT. A route with no configured limit still gets a limit, and a
 * limiter that cannot reach its store refuses the request rather than letting
 * it through unlimited: a control that switches itself off under load is not a
 * control.
 */
import { Injectable, ServiceUnavailableException } from '@nestjs/common';
import pg from 'pg';
import { loadConfig } from '../config.js';
import { log } from '../common/logging.js';
import type { TenantContext } from '../tenancy/tenant-context.js';

/** The window every limit is counted over. */
const WINDOW_MS = 60_000;

/**
 * The documented defaults, per bucket, per identity, per minute.
 *
 * These numbers are shaped by the pilot, not by a rule of thumb:
 *
 *   - `auth` is per IP, and an office of 200 people behind one NAT shares
 *     that IP. 60 a minute survives the morning sign-in rush and still stops
 *     credential stuffing, which does hundreds a minute.
 *   - `write` must survive a person adding employees one at a time through the
 *     UI (200 of them on the first day). 600 a minute is ten a second: far
 *     more than a person, far less than a runaway script.
 *   - `read` is high because the 300-VU load scenario drives one identity at
 *     roughly 8,600 requests a minute, and the read path must not be what
 *     breaks the measurement. It is still a limit - it stops a runaway, not a
 *     user.
 *   - `health` is never counted: a readiness probe that can be rate limited
 *     marks a healthy pod unready exactly when traffic is high.
 */
export const DEFAULT_LIMITS: Record<string, number> = {
  auth: 60,
  payroll_run: 10,
  payroll_preview: 30,
  // One onboarding sitting is 3-4 previews/commits plus register, ECR, PT and
  // bank exports. Ten a minute 429'd a human operator clicking through those
  // screens; sixty a minute absorbs normal operator bursts and still stops a
  // script hammering bulk file endpoints.
  import_export: 60,
  reconciliation: 30,
  read: 60000,
  write: 600,
  health: 1000000,
  default: 600,
};

export type Bucket = keyof typeof DEFAULT_LIMITS;

/**
 * The ONLY `/v1/auth` endpoints that are genuinely pre-identity (no session
 * yet) and must be counted by IP before guards run. `/v1/auth/tenants`,
 * `/v1/auth/me` and `/v1/auth/switch-tenant` REQUIRE an identity — counting
 * them on a shared per-IP sign-in budget meant 200 colleagues behind one
 * office NAT (or parallel suites from 127.0.0.1) shared one 60/min pool and
 * throttled ordinary company-switcher loads. Those session endpoints are
 * limited per verified tenant+user in `AuthController` after identity is
 * resolved, so this pool is never drained by authenticated browsing.
 */
export const PRE_IDENTITY_AUTH_PATHS = new Set([
  '/v1/auth/config',
  '/v1/auth/callback',
  '/v1/auth/join',
  '/v1/auth/self-signup',
  '/v1/auth/logout',
]);

export function isPreIdentityAuthPath(path: unknown): boolean {
  const clean = String(path ?? '').split('?')[0]!.toLowerCase().replace(/\/+$/, '');
  return PRE_IDENTITY_AUTH_PATHS.has(clean);
}

export interface RateLimitDecision {
  allowed: boolean;
  bucket: string;
  limit: number;
  count: number;
  retryAfterSeconds: number;
}

export interface WeightedRateLimitInput {
  limit: number;
  windowMs: number;
  currentCount: number;
  previousCount: number;
  elapsedInWindowMs: number;
}

export interface WeightedRateLimitDecision {
  allowed: boolean;
  limit: number;
  /** Exact smooth-window occupancy as a number (decision itself uses BigInt rational math). */
  weightedCount: number;
  /** Conservative wait in whole seconds; 0 when allowed, always >= 1 when denied. */
  retryAfterSeconds: number;
}

/**
 * Smooth two-window counter decision (Cloudflare-style weighted sliding window).
 *
 *   weighted = currentCount + previousCount * (1 - elapsedInWindowMs / windowMs)
 *   allowed  = weighted <= limit            (inclusive)
 *
 * The decision is computed with exact BigInt rational arithmetic:
 *   currentCount * windowMs + previousCount * (windowMs - elapsedMs) <= limit * windowMs
 * so no floating-point rounding can flip a boundary request.
 *
 * retryAfterSeconds is the smallest whole number of seconds until the weighted
 * occupancy would be at or below the limit again, at least 1 when denied.
 * When currentCount alone exceeds the limit, the wait includes the rest of the
 * current window plus the decay time in the next window.
 */
export function decideWeightedRateLimit(input: WeightedRateLimitInput): WeightedRateLimitDecision {
  const { limit, windowMs, currentCount, previousCount, elapsedInWindowMs } = input;
  if (!Number.isInteger(windowMs) || windowMs <= 0) {
    throw new RangeError('windowMs must be a positive integer');
  }
  if (!Number.isInteger(limit) || limit < 0) {
    throw new RangeError('limit must be a non-negative integer');
  }
  if (!Number.isInteger(currentCount) || currentCount < 0 || !Number.isInteger(previousCount) || previousCount < 0) {
    throw new RangeError('counts must be non-negative integers');
  }
  if (!Number.isFinite(elapsedInWindowMs)) {
    throw new RangeError('elapsedInWindowMs must be finite');
  }
  // Normalise an elapsed time at or past the end of the window by rolling the
  // two-window pair forward (current becomes previous, current resets to 0).
  // The service always passes 0 <= elapsed < windowMs; this makes the pure
  // helper well-defined for callers that advance the clock by retryAfterSeconds
  // across a window boundary.
  let elapsed = Math.max(elapsedInWindowMs, 0);
  let currentNow = currentCount;
  let previousNow = previousCount;
  if (elapsed >= windowMs) {
    const windows = Math.floor(elapsed / windowMs);
    elapsed -= windows * windowMs;
    if (windows === 1) {
      previousNow = currentNow;
      currentNow = 0;
    } else {
      previousNow = 0;
      currentNow = 0;
    }
  }
  const W = BigInt(windowMs);
  const current = BigInt(currentNow);
  const previous = BigInt(previousNow);
  const elapsedBig = BigInt(Math.floor(elapsed));
  const denominator = W;
  const numerator = current * W + previous * (W - elapsedBig);
  const allowed = numerator <= BigInt(limit) * W;

  let retryAfterSeconds = 0;
  if (!allowed) {
    let waitNumerator: bigint;
    let waitDenominator: bigint;
    if (currentNow <= limit) {
      // previousNow > 0 here (otherwise weighted <= current <= limit).
      waitNumerator = W * (previous - BigInt(limit - currentNow)) - elapsedBig * previous;
      waitDenominator = previous;
    } else {
      // Even at the end of this window currentNow alone is over the limit:
      // finish this window, then wait for currentNow to decay as previous
      // count in the next window until currentNow * (1 - e/W) <= limit.
      const remaining = W - elapsedBig;
      waitNumerator = remaining * current + W * (current - BigInt(limit));
      waitDenominator = current;
    }
    if (waitNumerator <= 0n) {
      retryAfterSeconds = 1;
    } else {
      const perSecond = waitDenominator * 1000n;
      const seconds = (waitNumerator + perSecond - 1n) / perSecond;
      retryAfterSeconds = Math.max(1, Number(seconds));
    }
  }

  return {
    allowed,
    limit,
    weightedCount: Number(numerator) / Number(denominator),
    retryAfterSeconds,
  };
}

/**
 * Which bucket a request belongs to.
 *
 * The buckets are ROUTE CLASSES, not exact paths: a new route under
 * `/v1/payroll/runs` is a payroll run without anyone having to remember to
 * classify it.
 *
 * The patterns name the actual bulk endpoints. An earlier version matched the
 * substring `/import`, which caught `/v1/reconciliation/imports` - the
 * comparison workspace, not a data import - and throttled a payroll manager
 * comparing two runs as if they were uploading a file.
 */
export function classifyRequest(path: unknown, method: unknown): string {
  const clean = String(path ?? '').split('?')[0]!.toLowerCase();
  const verb = String(method ?? 'GET').toUpperCase();

  if (clean === '/health' || clean.startsWith('/health')) return 'health';
  if (clean.includes('/auth') || clean.includes('/session') || clean.includes('/login')) return 'auth';
  if (clean.includes('/payroll/preview')) return 'payroll_preview';
  if (clean.includes('/payroll/runs') && verb === 'POST') return 'payroll_run';
  if (clean.includes('/reconciliation')) return 'reconciliation';
  if (
    clean.includes('/importers/') ||
    clean.includes('/exports/') ||
    clean.includes('/attendance/import')
  ) {
    return 'import_export';
  }
  if (verb === 'GET' || verb === 'HEAD') return 'read';
  return 'write';
}

/**
 * Pool sizing for the single-statement rate-limit counter. Each check is one
 * UPSERT round trip (~1-3 ms), so 4 connections serve thousands of checks per
 * second per task without hoarding direct owner connections on RDS (where
 * max_connections is only 79 on db.t4g.micro). A bounded checkout timeout
 * makes overload fail closed with 503 inside count() rather than hang forever.
 */
export function rateLimitPoolOptions(
  env: NodeJS.ProcessEnv = process.env,
): { max: number; connectionTimeoutMillis: number } {
  const raw = env.RATE_LIMIT_POOL_MAX;
  if (raw === undefined || raw === '') return { max: 4, connectionTimeoutMillis: 5000 };
  if (!/^\d+$/.test(raw)) {
    throw new Error(`RATE_LIMIT_POOL_MAX must be an integer between 1 and 32 (got '${raw}')`);
  }
  const max = Number(raw);
  if (!Number.isInteger(max) || max < 1 || max > 32) {
    throw new Error(`RATE_LIMIT_POOL_MAX must be an integer between 1 and 32 (got '${raw}')`);
  }
  return { max, connectionTimeoutMillis: 5000 };
}

@Injectable()
export class RateLimitService {
  /**
   * The counters are platform state, not tenant data: they are keyed by an
   * identity and a bucket and hold no payroll information, so they are read
   * and written with the owner role (which bypasses row-level security)
   * rather than inside a tenant transaction. A per-request tenant transaction
   * would cost four round trips for a counter that needs one.
   */
  private readonly pool: pg.Pool;

  constructor() {
    this.pool = new pg.Pool({
      connectionString: loadConfig().ownerDatabaseUrl,
      ...rateLimitPoolOptions(process.env),
      application_name: 'hrms-api-ratelimit',
    });
  }

  /**
   * The limit for a bucket: the tenant's own override, or the documented
   * default.
   *
   * The override is read in the SAME statement as the counter, so the whole
   * check costs one round trip and the limit is never stale. A separate read
   * would mean either two round trips per request or a cache - and a cached
   * limit is a limit that does not apply for as long as the cache lives.
   */
  private async limitAndCount(
    tenantId: string | null,
    bucket: string,
    key: string,
    fallback: number,
  ): Promise<{ currentCount: number; previousCount: number; limit: number }> {
    const now = Date.now();
    const windowStartMs = Math.floor(now / WINDOW_MS) * WINDOW_MS;
    const windowStart = new Date(windowStartMs).toISOString();
    const previousWindowStart = new Date(windowStartMs - WINDOW_MS).toISOString();
    // Bound the hot-row counter at 4x the default budget (capped at int4 max)
    // so a flooding identity stops incrementing the row once far over budget.
    const capCount = Math.min(2_147_483_647, Math.max(fallback * 4, fallback + 1, 1));
    const { rows } = await this.pool.query<{
      current_count: number | string;
      previous_count: number | string;
      lim: number | string;
    }>(
      `WITH limits AS (
         SELECT COALESCE(
                  CASE WHEN t.feature_flags->'rate_limits'->>$2 ~ '^[0-9]+$'
                       THEN (t.feature_flags->'rate_limits'->>$2)::int END,
                  $7) AS lim
           FROM (SELECT 1) AS one
           LEFT JOIN tenants t ON t.id = $1
       ),
       bumped AS (
         INSERT INTO rate_limit_buckets (tenant_id, bucket, key, window_start, count)
         SELECT $1, $3, $4, $5::timestamptz, 1
           ON CONFLICT (bucket, key, window_start)
             DO UPDATE SET count = LEAST(rate_limit_buckets.count + 1, $8)
         RETURNING count
       ),
       previous AS (
         SELECT count
           FROM rate_limit_buckets
          WHERE bucket = $3 AND key = $4 AND window_start = $6::timestamptz
       )
       SELECT bumped.count AS current_count,
              COALESCE(previous.count, 0) AS previous_count,
              limits.lim AS lim
         FROM bumped CROSS JOIN limits LEFT JOIN previous ON true`,
      [tenantId, bucket, bucket, key, windowStart, previousWindowStart, fallback, capCount],
    );
    const row = rows[0];
    return {
      currentCount: Number(row?.current_count ?? 1),
      previousCount: Number(row?.previous_count ?? 0),
      limit: Number(row?.lim ?? fallback),
    };
  }

  /**
   * Count one request against a bucket and say whether it is allowed.
   *
   * One statement: the current bucket is incremented (bounded), the tenant's
   * override is read, and the previous window's count comes back in the same
   * round trip. The smooth two-window decision uses exact integer arithmetic.
   */
  async count(
    tenantId: string | null,
    bucket: string,
    key: string,
    limit: number,
  ): Promise<RateLimitDecision> {
    const now = Date.now();
    const windowStartMs = Math.floor(now / WINDOW_MS) * WINDOW_MS;
    const elapsedInWindowMs = now - windowStartMs;
    try {
      const counted = await this.limitAndCount(tenantId, bucket, key, limit);
      const decision = decideWeightedRateLimit({
        limit: counted.limit,
        windowMs: WINDOW_MS,
        currentCount: counted.currentCount,
        previousCount: counted.previousCount,
        elapsedInWindowMs,
      });
      return {
        allowed: decision.allowed,
        bucket,
        limit: decision.limit,
        count: Math.ceil(decision.weightedCount),
        retryAfterSeconds: decision.retryAfterSeconds,
      };
    } catch (error) {
      // DENY BY DEFAULT: the limiter could not decide, so the request is not
      // let through unlimited. A 503 says "we could not check", which is true;
      // a silent pass would say nothing at all.
      log('error', 'rate limiter could not count, refusing the request', {
        bucket,
        key,
        message: error instanceof Error ? error.message : String(error),
      });
      throw new ServiceUnavailableException('the rate limiter is unavailable');
    }
  }

  /** The limit for a bucket, from the defaults. */
  defaultLimit(bucket: string): number {
    return DEFAULT_LIMITS[bucket] ?? DEFAULT_LIMITS.default!;
  }

  /**
   * Check a request whose identity is VERIFIED (the tenant guard has already
   * resolved it). Keyed by tenant + user, so one user cannot spend another
   * user's budget, and one tenant cannot spend another's.
   */
  async checkVerified(
    context: TenantContext,
    path: unknown,
    method: unknown,
  ): Promise<RateLimitDecision | null> {
    const bucket = classifyRequest(path, method);
    if (bucket === 'health') return null; // a probe must never be rate limited
    const key = `t:${context.tenantId}:u:${context.userId}`;
    return this.count(context.tenantId, bucket, key, this.defaultLimit(bucket));
  }

  /**
   * Check a genuinely pre-identity auth request (sign-in/config/callback/
   * invite-join) by IP only. Authenticated session endpoints return null here
   * and are limited per verified user by `AuthController`.
   */
  async checkAnonymous(ip: string, path: unknown, method: unknown): Promise<RateLimitDecision | null> {
    const bucket = classifyRequest(path, method);
    if (bucket !== 'auth' || !isPreIdentityAuthPath(path)) return null;
    const limit = this.defaultLimit(bucket);
    return this.count(null, bucket, `ip:${ip}`, limit);
  }

  async onModuleDestroy(): Promise<void> {
    await this.pool.end();
  }
}
