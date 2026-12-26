/**
 * Retry backoff for the payroll job queue (F-07).
 *
 * AWS "Full Jitter": sleep = random(0, min(cap, base * 2^attempt)).
 * The exponent is clamped at 16 before the power so huge attempt numbers can
 * never overflow to Infinity; `random` is injectable so tests can verify the
 * exact bounds deterministically.
 */
export interface FullJitterOptions {
  baseMs?: number;
  capMs?: number;
}

const MAX_EXPONENT = 16;

function clampAttempt(attempt: number): number {
  if (!Number.isFinite(attempt)) return 0;
  return Math.min(Math.max(0, Math.floor(attempt)), MAX_EXPONENT);
}

/** The exclusive upper bound of the jitter window for an attempt. */
export function fullJitterCeilingMs(
  attempt: number,
  opts: FullJitterOptions = {},
): number {
  const baseMs = opts.baseMs ?? 1_000;
  const capMs = opts.capMs ?? 60_000;
  if (!Number.isFinite(baseMs) || baseMs <= 0) {
    throw new Error('fullJitterCeilingMs: baseMs must be a positive finite number');
  }
  if (!Number.isFinite(capMs) || capMs <= 0) {
    throw new Error('fullJitterCeilingMs: capMs must be a positive finite number');
  }
  return Math.min(capMs, baseMs * 2 ** clampAttempt(attempt));
}

/**
 * Delay in whole milliseconds, always in [0, ceiling(attempt)).
 * `random` must be in [0, 1); values outside are clamped defensively so a
 * buggy RNG can never produce a negative delay or exceed the cap.
 */
export function fullJitterDelayMs(
  attempt: number,
  opts: FullJitterOptions = {},
  random: () => number = Math.random,
): number {
  const ceiling = fullJitterCeilingMs(attempt, opts);
  const raw = random();
  let r = Number.isFinite(raw) ? raw : 0;
  if (r < 0) r = 0;
  if (r >= 1) r = 1 - Number.EPSILON;
  return Math.floor(r * ceiling);
}
