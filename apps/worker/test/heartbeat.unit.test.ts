import { describe, expect, it } from 'vitest';
import { startHeartbeatLoop } from '../src/heartbeat.js';

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

describe('heartbeat loop (F-06 crash safety)', () => {
  it('survives a rejecting pool.connect repeatedly without unhandledRejection, then recovers', async () => {
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => {
      unhandled.push(reason);
    };
    process.on('unhandledRejection', onUnhandled);
    try {
      let fail = true;
      const fakePool = {
        async connect(): Promise<{ release(): void }> {
          if (fail) throw new Error('connect ECONNREFUSED 127.0.0.1:55439');
          return { release() {} };
        },
      };
      const errors: string[] = [];
      let recovered = 0;
      let leaseLost = 0;
      const handle = startHeartbeatLoop({
        intervalMs: 5,
        maxConsecutiveFailures: 20,
        renew: async () => {
          const client = await fakePool.connect();
          try {
            return true;
          } finally {
            client.release();
          }
        },
        onError: (error) => {
          errors.push(error instanceof Error ? error.message : String(error));
        },
        onRecover: (missed) => {
          recovered += missed > 0 ? 1 : 0;
        },
        onLeaseLost: () => {
          leaseLost += 1;
        },
      });
      await sleep(40);
      expect(errors.length).toBeGreaterThanOrEqual(2);
      expect(handle.isRunning()).toBe(true);
      expect(leaseLost).toBe(0);
      fail = false;
      await sleep(30);
      expect(recovered).toBeGreaterThanOrEqual(1);
      expect(handle.isRunning()).toBe(true);
      expect(leaseLost).toBe(0);
      handle.stop();
      expect(handle.isRunning()).toBe(false);
      // Give any stray microtask a turn to surface.
      await sleep(10);
      expect(unhandled).toHaveLength(0);
    } finally {
      process.off('unhandledRejection', onUnhandled);
    }
  });

  it('never overlaps renewals even when a renew hangs longer than the interval', async () => {
    let active = 0;
    let maxActive = 0;
    let calls = 0;
    const handle = startHeartbeatLoop({
      intervalMs: 5,
      renew: async () => {
        calls += 1;
        active += 1;
        maxActive = Math.max(maxActive, active);
        await sleep(25);
        active -= 1;
        return true;
      },
    });
    await sleep(75);
    handle.stop();
    expect(calls).toBeGreaterThanOrEqual(2);
    expect(maxActive).toBe(1);
  });

  it('stops and reports LEASE_REJECTED when renew returns false', async () => {
    const reasons: string[] = [];
    let calls = 0;
    const handle = startHeartbeatLoop({
      intervalMs: 5,
      renew: async () => {
        calls += 1;
        return calls < 2;
      },
      onLeaseLost: (reason) => reasons.push(reason),
    });
    await sleep(50);
    expect(reasons).toEqual(['LEASE_REJECTED']);
    expect(handle.isRunning()).toBe(false);
    const afterStop = calls;
    await sleep(25);
    expect(calls).toBe(afterStop);
  });

  it('stops after maxConsecutiveFailures consecutive rejections', async () => {
    const reasons: string[] = [];
    let calls = 0;
    const handle = startHeartbeatLoop({
      intervalMs: 5,
      maxConsecutiveFailures: 3,
      renew: async () => {
        calls += 1;
        throw new Error('db unavailable');
      },
      onError: () => {
        throw new Error('logging callback exploded too');
      },
      onLeaseLost: (reason) => reasons.push(reason),
    });
    await sleep(70);
    expect(calls).toBe(3);
    expect(reasons).toEqual(['CONSECUTIVE_FAILURES']);
    expect(handle.isRunning()).toBe(false);
  });

  it('stop() cancels the pending timer and no call happens after stop', async () => {
    let calls = 0;
    const handle = startHeartbeatLoop({
      intervalMs: 10,
      renew: async () => {
        calls += 1;
        return true;
      },
    });
    handle.stop();
    await sleep(35);
    expect(calls).toBe(0);
    expect(handle.isRunning()).toBe(false);
  });
});
