/**
 * Proof that the failure messages are useful.
 *
 * The reason this repository moved from a hand-rolled PRNG to fast-check is
 * the failure output. A `mulberry32` case is a seed and an index: when an
 * invariant broke, the report said "seed 1002, index 47" and re-deriving the
 * case was manual work. A fast-check counterexample is the SMALLEST input
 * that still breaks the law.
 *
 * These tests assert that shrinking actually happens — a property test suite
 * that cannot shrink is just a random test suite with extra steps.
 *
 * (fast-check v5 dropped `fc.check()`, so the counterexample is read out of
 * the failure message that `fc.assert()` throws. The message format is
 * stable: "Counterexample: [...]" followed by "Shrunk N time(s)".)
 */
import { describe, expect, it } from 'vitest';
import * as fc from 'fast-check';
import { runPayroll, snapshotFrom, snapshotSpecArb, type SnapshotSpec } from './arbitraries.js';

/** The gross of the smallest employee the generator can produce, in paise. */
const MINIMUM_GROSS = 1_700_000n;

interface Failure<T> {
  counterexample: T;
  numShrinks: number;
  seed: number;
  path: string;
}

async function captureFailure<T extends unknown[]>(
  property: fc.Property<T>,
  numRuns: number,
  /**
   * A PINNED seed. These tests assert an exact shrinking outcome (the smallest
   * counterexample, and that at least one shrink happened), and fast-check
   * draws a fresh random seed per run: with an unpinned seed the search can
   * land on an already-minimal failing case first, which then shrinks zero
   * times and the assertion fails at random. The seed makes the run
   * reproducible - the assertions themselves are unchanged.
   */
  seed: number,
): Promise<Failure<T>> {
  try {
    // fast-check v5's `assert` is declared as returning a promise; awaiting it
    // catches the failure whether it is thrown synchronously or rejected.
    await fc.assert(property, { numRuns, seed });
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    const counterexample = /Counterexample:\s*(\[[^\n]*\])/.exec(message);
    if (!counterexample) {
      throw new Error(`no counterexample in the failure report:\n${message}`);
    }
    const shrunk = /Shrunk (\d+) time/.exec(message);
    const seed = /seed: (-?\d+)/.exec(message);
    const path = /path: "([^"]+)"/.exec(message);
    return {
      counterexample: JSON.parse(counterexample[1]!) as T,
      numShrinks: shrunk ? Number(shrunk[1]) : 0,
      seed: seed ? Number(seed[1]) : 0,
      path: path ? path[1]! : '',
    };
  }
  throw new Error('the property was expected to fail, but it passed');
}

function grossOf(spec: SnapshotSpec): bigint {
  return runPayroll(snapshotFrom(spec)).grossPaise;
}

describe('shrinking', () => {
  it('shrinks a numeric counterexample to the smallest failing value', async () => {
    const failure = await captureFailure(
      fc.property(fc.integer({ min: 0, max: 1000 }), (n) => n < 5),
      200,
      1001,
    );
    expect(failure.counterexample[0]).toBe(5);
    expect(failure.numShrinks).toBeGreaterThan(0);
  });

  it('shrinks a two-value counterexample to the smallest failing sum', async () => {
    const failure = await captureFailure(
      fc.property(
        fc.integer({ min: 0, max: 100 }),
        fc.integer({ min: 0, max: 100 }),
        (a, b) => a + b < 12,
      ),
      500,
      2002,
    );
    const [a, b] = failure.counterexample as [number, number];
    expect(a + b).toBe(12);
    expect(failure.numShrinks).toBeGreaterThan(0);
  });

  it('shrinks a payroll counterexample to the smallest employee that still breaks it', async () => {
    const failure = await captureFailure(
      fc.property(snapshotSpecArb, (spec) => grossOf(spec) > MINIMUM_GROSS),
      3000,
      3003,
    );
    const spec = failure.counterexample[0] as SnapshotSpec;
    expect(failure.numShrinks).toBeGreaterThan(0);
    // The shrunk employee is the smallest one the generator can build: no loss
    // of pay, no overtime, the smallest salary.
    expect(spec.lopAbsent).toBe(0);
    expect(spec.lopHalf).toBe(0);
    expect(spec.otMinutes).toBe(0);
    expect(spec.basicPaise).toBe(1_000_000);
    expect(spec.specialPaise).toBe(200_000);
    expect(spec.conveyancePaise).toBe(100_000);
    // ₹10,000 basic + ₹4,000 HRA + ₹2,000 special allowance + ₹1,000
    // conveyance.
    expect(grossOf(spec)).toBe(MINIMUM_GROSS);
  });
});
