/**
 * Crash-safe worker heartbeat loop (F-06).
 *
 * Replaces the old `setInterval(() => { void db.renewLease(...) })`, which had
 * three defects:
 *   1. no catch — a rejected `pool.connect()` / query became an unhandled
 *      Promise rejection, which Node 22 terminates the process on;
 *   2. `setInterval` could overlap renewals if a query hung;
 *   3. the boolean result of `renew_job_lease` was ignored, so a worker whose
 *      lease was lost kept computing.
 *
 * This self-scheduling `setTimeout` loop:
 *   * never overlaps (`inFlight` guard);
 *   * catches every rejection in the async callback and reports it via
 *     `onError` (logging is the caller's concern; no secrets are logged here);
 *   * stops and calls `onLeaseLost` when `renew()` returns false (lease is no
 *     longer ours) or after `maxConsecutiveFailures` consecutive errors;
 *   * resumes normally when a transient rejection clears before the threshold.
 */
export interface HeartbeatLoopOptions {
  intervalMs: number;
  renew: () => Promise<boolean>;
  onLeaseLost?: (reason: 'LEASE_REJECTED' | 'CONSECUTIVE_FAILURES') => void;
  onError?: (error: unknown, consecutiveFailures: number) => void;
  onRecover?: (missedBeats: number) => void;
  maxConsecutiveFailures?: number;
}

export interface HeartbeatLoopHandle {
  stop(): void;
  isRunning(): boolean;
  isInFlight(): boolean;
}

function safeCall<TArgs extends unknown[]>(fn: ((...args: TArgs) => void) | undefined, ...args: TArgs): void {
  if (!fn) return;
  try {
    fn(...args);
  } catch {
    // A callback (usually logging) must never take down the heartbeat loop.
  }
}

export function startHeartbeatLoop(opts: HeartbeatLoopOptions): HeartbeatLoopHandle {
  const intervalMs =
    Number.isFinite(opts.intervalMs) && opts.intervalMs > 0 ? opts.intervalMs : 60_000;
  const maxFailures =
    opts.maxConsecutiveFailures !== undefined && opts.maxConsecutiveFailures > 0
      ? Math.floor(opts.maxConsecutiveFailures)
      : 3;
  let stopped = false;
  let inFlight = false;
  let timer: ReturnType<typeof setTimeout> | null = null;
  let consecutiveFailures = 0;

  const stop = (): void => {
    stopped = true;
    if (timer !== null) {
      clearTimeout(timer);
      timer = null;
    }
  };

  const schedule = (): void => {
    if (stopped) return;
    timer = setTimeout(() => {
      timer = null;
      void tick();
    }, intervalMs);
  };

  const tick = async (): Promise<void> => {
    if (stopped) return;
    if (inFlight) {
      schedule();
      return;
    }
    inFlight = true;
    try {
      let ok = false;
      try {
        ok = await opts.renew();
      } catch (error) {
        consecutiveFailures += 1;
        safeCall(opts.onError, error, consecutiveFailures);
        if (consecutiveFailures >= maxFailures) {
          stop();
          safeCall(opts.onLeaseLost, 'CONSECUTIVE_FAILURES');
          return;
        }
        return;
      }
      if (stopped) return;
      if (ok === true) {
        if (consecutiveFailures > 0) {
          const missed = consecutiveFailures;
          consecutiveFailures = 0;
          safeCall(opts.onRecover, missed);
        }
        return;
      }
      // renew() completed and reported the lease is no longer ours (stale
      // fence token, expired lease, or job no longer LEASED).
      stop();
      safeCall(opts.onLeaseLost, 'LEASE_REJECTED');
    } catch (unexpected) {
      // Defensive: even an error thrown by a callback is contained here.
      consecutiveFailures += 1;
      safeCall(opts.onError, unexpected, consecutiveFailures);
      if (consecutiveFailures >= maxFailures) {
        stop();
        safeCall(opts.onLeaseLost, 'CONSECUTIVE_FAILURES');
      }
    } finally {
      inFlight = false;
      if (!stopped) schedule();
    }
  };

  schedule();

  return {
    stop,
    isRunning: () => !stopped,
    isInFlight: () => inFlight,
  };
}
