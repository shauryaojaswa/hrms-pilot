import { describe, expect, it } from 'vitest';
import {
  MoneyError,
  RoundingMode,
  formatINR,
  fromDecimal,
  mulRate,
  paise,
  paiseToRupeeString,
  roundDecimalToRupee,
  roundToRupee,
  roundToTenRupees,
  rupeesToPaise,
  sum,
  toDecimal,
} from '@hrms/money';
import { Decimal } from 'decimal.js';

describe('money invariants', () => {
  it('parses rupee strings exactly, with no float path', () => {
    expect(rupeesToPaise('1234.56')).toBe(123456n);
    expect(rupeesToPaise('₹1,23,456.78')).toBe(12345678n);
    expect(rupeesToPaise('-12.5')).toBe(-1250n);
    expect(rupeesToPaise('100')).toBe(10000n);
  });

  it('refuses to build money from a fractional number', () => {
    expect(() => paise(12.5)).toThrow(MoneyError);
    expect(() => paise('12.5')).toThrow(MoneyError);
    expect(paise(1250)).toBe(1250n);
  });

  it('refuses a JS number as a rate (float creep guard)', () => {
    // @ts-expect-error — the type forbids numbers; the runtime guard backs it up.
    expect(() => mulRate(paise(10000), 0.1)).toThrow(MoneyError);
    expect(mulRate(paise(10000), '0.1').toString()).toBe('1000');
  });

  it('rounds to the nearest rupee without double-rounding', () => {
    // 10049.6 paise = ₹100.496 → ₹100. Rounding to paise first (10050) would
    // then round UP to ₹101 — the classic double-rounding bug.
    expect(roundDecimalToRupee(new Decimal('10049.6'))).toBe(10000n);
    expect(roundToRupee(paise(10050))).toBe(10100n);
    expect(roundDecimalToRupee(new Decimal('10050'))).toBe(10100n);
  });

  it('rounds ESI-style to the next higher rupee', () => {
    expect(roundDecimalToRupee(new Decimal('15750'), RoundingMode.CEIL)).toBe(15800n);
    expect(roundDecimalToRupee(new Decimal('15700'), RoundingMode.CEIL)).toBe(15700n);
  });

  it('rounds to the nearest ₹10 for s.516 ITA 2025', () => {
    // ₹1,508.04 → ₹1,510; ₹1,505.00 is the half-way point and rounds up too.
    expect(roundToTenRupees(paise(150804))).toBe(151000n);
    expect(roundToTenRupees(paise(150499))).toBe(150000n);
    expect(roundToTenRupees(paise(150500))).toBe(151000n);
  });

  it('formats with Indian digit grouping', () => {
    expect(formatINR(paise(12345678))).toBe('₹1,23,456.78');
    expect(formatINR(paise(100000))).toBe('₹1,000.00');
    expect(formatINR(paise(-5050))).toBe('-₹50.50');
    expect(paiseToRupeeString(paise(12345678))).toBe('123456.78');
  });

  it('keeps exactness through a long division chain', () => {
    // 1/3 style division that would drift in floating point.
    const third = toDecimal(paise(100000)).div(3);
    expect(fromDecimal(third).toString()).toBe('33333');
    expect(sum([paise(33333), paise(33333), paise(33334)])).toBe(100000n);
  });

  it('F-25: is immune to global decimal.js Decimal.set() mutations by unrelated code', async () => {
    const rawModule = await import('decimal.js');
    const RawDefault = (rawModule.default ?? rawModule) as unknown as {
      set: (cfg: { precision: number; rounding: number }) => void;
      ROUND_DOWN: number;
      ROUND_HALF_UP: number;
    };
    try {
      RawDefault.set({ precision: 5, rounding: RawDefault.ROUND_DOWN });
      // 100000 / 7 at 50-digit HALF_UP precision is 14285 (2 dp after rounding to paise),
      // whereas 5-digit ROUND_DOWN precision would compute 14285.71 → 14285 differently on
      // a direct division check — assert exact intermediate string precision:
      expect(toDecimal(paise(100000)).div(7).toString()).toBe('14285.714285714285714285714285714285714285714285714');
      expect(fromDecimal(toDecimal(paise(100000)).div(7))).toBe(14286n);
    } finally {
      // Restore decimal.js's own defaults so nothing else in the worker sees a mutated global.
      RawDefault.set({ precision: 20, rounding: RawDefault.ROUND_HALF_UP });
    }
  });
});
