/**
 * Wave 2 — weighted two-window rate-limit decision (pure unit/property tests).
 */
import { describe, expect, it } from 'vitest';
import * as fc from 'fast-check';
import { decideWeightedRateLimit } from '../src/ratelimit/rate-limit.service.js';

const WINDOW_MS = 60_000;

describe('decideWeightedRateLimit', () => {
  it('is inclusive at the limit', () => {
    const atLimit = decideWeightedRateLimit({
      limit: 10,
      windowMs: WINDOW_MS,
      currentCount: 10,
      previousCount: 0,
      elapsedInWindowMs: 0,
    });
    expect(atLimit.allowed).toBe(true);
    expect(atLimit.weightedCount).toBe(10);
    expect(atLimit.retryAfterSeconds).toBe(0);

    const overLimit = decideWeightedRateLimit({
      limit: 10,
      windowMs: WINDOW_MS,
      currentCount: 11,
      previousCount: 0,
      elapsedInWindowMs: 0,
    });
    expect(overLimit.allowed).toBe(false);
    expect(overLimit.retryAfterSeconds).toBeGreaterThanOrEqual(1);
  });

  it('refuses a fixed-window boundary burst that the old fixed window allowed', () => {
    // Second window starts 100ms in; the previous window had 9 requests and
    // this window already saw 9. Fixed window would allow 11+ requests in the
    // new minute; smooth weighted count is 9 + 9*(1 - 100/60000) ≈ 17.98 > 10.
    const burst = decideWeightedRateLimit({
      limit: 10,
      windowMs: WINDOW_MS,
      currentCount: 9,
      previousCount: 9,
      elapsedInWindowMs: 100,
    });
    expect(burst.allowed).toBe(false);
    expect(burst.weightedCount).toBeCloseTo(9 + 9 * (1 - 100 / 60_000), 9);
    expect(burst.retryAfterSeconds).toBeGreaterThanOrEqual(1);

    // Advancing the clock by exactly retryAfterSeconds makes it allowed again.
    const later = decideWeightedRateLimit({
      limit: 10,
      windowMs: WINDOW_MS,
      currentCount: 9,
      previousCount: 9,
      elapsedInWindowMs: 100 + burst.retryAfterSeconds * 1000,
    });
    expect(later.allowed).toBe(true);

    // 10th request with previous 9 at 100ms: weighted ≈ 9.985 <= 10 allows.
    const boundary10 = decideWeightedRateLimit({
      limit: 10,
      windowMs: WINDOW_MS,
      currentCount: 1,
      previousCount: 9,
      elapsedInWindowMs: 100,
    });
    expect(boundary10.allowed).toBe(true);
  });

  it('uses exact integer rational arithmetic at an otherwise-floating boundary', () => {
    // current=1, prev=3, limit=4, elapsed=45000 -> weighted = 1 + 3*0.25 = 1.75 allowed.
    // elapsed=0 -> weighted=4 exactly allowed (inclusive).
    expect(
      decideWeightedRateLimit({
        limit: 4,
        windowMs: WINDOW_MS,
        currentCount: 1,
        previousCount: 3,
        elapsedInWindowMs: 0,
      }).allowed,
    ).toBe(true);
    const denied = decideWeightedRateLimit({
      limit: 4,
      windowMs: WINDOW_MS,
      currentCount: 1,
      previousCount: 4,
      elapsedInWindowMs: 0,
    });
    expect(denied.allowed).toBe(false);
    expect(denied.weightedCount).toBe(5);
  });

  it('computes retryAfterSeconds for a current count already over the limit', () => {
    const d = decideWeightedRateLimit({
      limit: 3,
      windowMs: WINDOW_MS,
      currentCount: 6,
      previousCount: 0,
      elapsedInWindowMs: 0,
    });
    expect(d.allowed).toBe(false);
    // Wait out this window (60s) then decay 6 -> 3 at half of next window (30s) = 90s.
    expect(d.retryAfterSeconds).toBeGreaterThanOrEqual(90);
    expect(d.retryAfterSeconds).toBeLessThanOrEqual(91);
    // In the next window: previous=6, current=0, elapsed=retry-60s -> allowed.
    const next = decideWeightedRateLimit({
      limit: 3,
      windowMs: WINDOW_MS,
      currentCount: 0,
      previousCount: 6,
      elapsedInWindowMs: (d.retryAfterSeconds - 60) * 1000,
    });
    expect(next.allowed).toBe(true);
  });

  it('rejects malformed numeric inputs loudly', () => {
    const base = { limit: 10, windowMs: 60_000, currentCount: 0, previousCount: 0, elapsedInWindowMs: 0 };
    expect(() => decideWeightedRateLimit({ ...base, windowMs: 0 })).toThrow(RangeError);
    expect(() => decideWeightedRateLimit({ ...base, limit: -1 })).toThrow(RangeError);
    expect(() => decideWeightedRateLimit({ ...base, currentCount: 1.5 })).toThrow(RangeError);
    expect(() => decideWeightedRateLimit({ ...base, previousCount: -1 })).toThrow(RangeError);
    expect(() => decideWeightedRateLimit({ ...base, elapsedInWindowMs: Number.NaN })).toThrow(RangeError);
  });

  it('property: denied => retryAfterSeconds >= 1 and waiting that long allows (same or next window)', async () => {
    await fc.assert(
      fc.property(
        fc.integer({ min: 0, max: 100 }),
        fc.integer({ min: 0, max: 200 }),
        fc.integer({ min: 0, max: 200 }),
        fc.integer({ min: 0, max: WINDOW_MS - 1 }),
        (limit, currentCount, previousCount, elapsedInWindowMs) => {
          const decision = decideWeightedRateLimit({
            limit,
            windowMs: WINDOW_MS,
            currentCount,
            previousCount,
            elapsedInWindowMs,
          });
          if (decision.allowed) {
            expect(decision.retryAfterSeconds).toBe(0);
            return;
          }
          expect(decision.retryAfterSeconds).toBeGreaterThanOrEqual(1);
          if (currentCount <= limit) {
            const later = decideWeightedRateLimit({
              limit,
              windowMs: WINDOW_MS,
              currentCount,
              previousCount,
              elapsedInWindowMs: elapsedInWindowMs + decision.retryAfterSeconds * 1000,
            });
            expect(later.allowed).toBe(true);
          } else {
            const remainingInWindow = WINDOW_MS - elapsedInWindowMs;
            const intoNextWindow = Math.max(
              0,
              decision.retryAfterSeconds * 1000 - remainingInWindow,
            );
            const next = decideWeightedRateLimit({
              limit,
              windowMs: WINDOW_MS,
              currentCount: 0,
              previousCount: currentCount,
              elapsedInWindowMs: intoNextWindow,
            });
            expect(next.allowed).toBe(true);
          }
        },
      ),
      { numRuns: 500 },
    );
  });
});
