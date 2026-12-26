import { describe, expect, it } from 'vitest';
import {
  fullJitterCeilingMs,
  fullJitterDelayMs,
  type FullJitterOptions,
} from '../src/backoff.js';

describe('backoff.fullJitterDelayMs (F-07)', () => {
  it('always returns a delay in [0, ceiling) for attempts 0..30 and seeded RNG values', () => {
    const samples = [0, 0.1, 0.25, 0.5, 0.99];
    for (let attempt = 0; attempt <= 30; attempt++) {
      const ceiling = fullJitterCeilingMs(attempt);
      expect(ceiling).toBeGreaterThan(0);
      for (const r of samples) {
        const delay = fullJitterDelayMs(attempt, undefined, () => r);
        expect(Number.isInteger(delay)).toBe(true);
        expect(delay).toBeGreaterThanOrEqual(0);
        expect(delay).toBeLessThan(ceiling);
        expect(delay).toBe(Math.floor(r * ceiling));
      }
    }
  });

  it('has a monotonic non-decreasing ceiling in attempt and caps at 60s by default', () => {
    let previous = 0;
    for (let attempt = 0; attempt <= 30; attempt++) {
      const ceiling = fullJitterCeilingMs(attempt);
      expect(ceiling).toBeGreaterThanOrEqual(previous);
      previous = ceiling;
    }
    expect(fullJitterCeilingMs(0)).toBe(1_000);
    expect(fullJitterCeilingMs(1)).toBe(2_000);
    expect(fullJitterCeilingMs(5)).toBe(32_000);
    expect(fullJitterCeilingMs(6)).toBe(60_000);
    expect(fullJitterCeilingMs(30)).toBe(60_000);
    expect(fullJitterCeilingMs(1_000_000)).toBe(60_000); // exponent clamped, no overflow
    expect(fullJitterCeilingMs(Number.NaN)).toBe(1_000);
    expect(fullJitterCeilingMs(-5)).toBe(1_000);
  });

  it('honours custom base/cap and clamps out-of-range random values', () => {
    const opts: FullJitterOptions = { baseMs: 250, capMs: 1_500 };
    expect(fullJitterCeilingMs(0, opts)).toBe(250);
    expect(fullJitterCeilingMs(1, opts)).toBe(500);
    expect(fullJitterCeilingMs(2, opts)).toBe(1_000);
    expect(fullJitterCeilingMs(3, opts)).toBe(1_500);
    expect(fullJitterDelayMs(3, opts, () => 0.5)).toBe(750);
    expect(fullJitterDelayMs(3, opts, () => -1)).toBe(0);
    expect(fullJitterDelayMs(3, opts, () => 1)).toBeLessThan(1_500);
    expect(fullJitterDelayMs(3, opts, () => 2)).toBeLessThan(1_500);
    expect(fullJitterDelayMs(3, opts, () => Number.NaN)).toBe(0);
    expect(() => fullJitterCeilingMs(0, { baseMs: 0 })).toThrow(/baseMs/);
    expect(() => fullJitterCeilingMs(0, { capMs: -1 })).toThrow(/capMs/);
  });
});
