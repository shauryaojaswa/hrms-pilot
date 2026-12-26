import { describe, expect, it } from 'vitest';
import DecimalDefault from 'decimal.js';
import {
  Decimal,
  MoneyError,
  PAISE_PER_RUPEE,
  PAISE_PER_TEN_RUPEES,
  RoundingMode,
  abs,
  compare,
  div,
  formatINR,
  fromDecimal,
  isNegative,
  mulRate,
  paise,
  paiseToRupeeString,
  round,
  roundDecimalToRupee,
  roundDecimalToTenRupees,
  roundToRupee,
  roundToTenRupees,
  rupeesToPaise,
  sum,
  toDecimal,
} from '../src/index.js';

describe('money mutation-kill boundaries', () => {
  it('MoneyError sets its own name and preserves the message', () => {
    const error = new MoneyError('boom');
    expect(error).toBeInstanceOf(Error);
    expect(error).toBeInstanceOf(MoneyError);
    expect(error.name).toBe('MoneyError');
    expect(error.message).toBe('boom');
  });

  it('paise accepts bigint, safe integers and trimmed integer strings', () => {
    expect(paise(123n)).toBe(123n);
    expect(paise(0n)).toBe(0n);
    expect(paise(-9007199254740993n)).toBe(-9007199254740993n);
    expect(paise(1250)).toBe(1250n);
    expect(paise(-42)).toBe(-42n);
    expect(paise('1250')).toBe(1250n);
    expect(paise('-42')).toBe(-42n);
    expect(paise('0')).toBe(0n);
    expect(paise(' 123 ')).toBe(123n);
    expect(paise('\t-7\n')).toBe(-7n);
  });

  it('paise rejects non-integer numbers, unsafe numbers and malformed strings with exact messages', () => {
    expect(() => paise(12.5)).toThrow(
      'paise() refuses non-integer or unsafe number 12.5. Money is integer paise — use rupeesToPaise("12.34") or a bigint.',
    );
    expect(() => paise(Number.MAX_SAFE_INTEGER + 1)).toThrow(
      'paise() refuses non-integer or unsafe number 9007199254740992. Money is integer paise — use rupeesToPaise("12.34") or a bigint.',
    );
    expect(() => paise('12.5')).toThrow(
      'paise() expects an integer string, got "12.5". Use rupeesToPaise() for decimals.',
    );
    expect(() => paise('12a')).toThrow(MoneyError);
    expect(() => paise('')).toThrow(MoneyError);
    expect(() => paise('1.0')).toThrow(MoneyError);
  });

  it('rupeesToPaise parses signs, symbols, grouping, whitespace and 0-2 decimal places exactly', () => {
    expect(rupeesToPaise('1234.56')).toBe(123456n);
    expect(rupeesToPaise('₹1,23,456.78')).toBe(12345678n);
    expect(rupeesToPaise('  12.5  ')).toBe(1250n);
    expect(rupeesToPaise('₹ 1,234')).toBe(123400n);
    expect(rupeesToPaise('12.3')).toBe(1230n);
    expect(rupeesToPaise('12.30')).toBe(1230n);
    expect(rupeesToPaise('-12.5')).toBe(-1250n);
    expect(rupeesToPaise('-0.05')).toBe(-5n);
    expect(rupeesToPaise('0')).toBe(0n);
    expect(rupeesToPaise('0.00')).toBe(0n);
    expect(rupeesToPaise('9007199254740993.99')).toBe(900719925474099399n);
  });

  it('rupeesToPaise rejects inputs that do not match the whole string', () => {
    expect(() => rupeesToPaise('abc123')).toThrow(MoneyError);
    expect(() => rupeesToPaise('123abc')).toThrow(MoneyError);
    expect(() => rupeesToPaise('12.345')).toThrow(MoneyError);
    expect(() => rupeesToPaise('12.')).toThrow(MoneyError);
    expect(() => rupeesToPaise('.5')).toThrow(MoneyError);
    expect(() => rupeesToPaise('')).toThrow(MoneyError);
    expect(() => rupeesToPaise('--12')).toThrow(MoneyError);
    expect(() => rupeesToPaise('abc123')).toThrow(
      'rupeesToPaise() cannot parse "abc123" (max 2 decimal places expected).',
    );
    expect(() => rupeesToPaise('12.345')).toThrow(
      'rupeesToPaise() cannot parse "12.345" (max 2 decimal places expected).',
    );
  });

  it('toDecimal and fromDecimal preserve exact values and round with every named mode', () => {
    expect(toDecimal(paise(123456n)).toString()).toBe('123456');
    expect(toDecimal(paise(-5050n)).toString()).toBe('-5050');
    expect(fromDecimal(new Decimal('2.5'))).toBe(3n);
    expect(fromDecimal(new Decimal('2.5'), RoundingMode.HALF_EVEN)).toBe(2n);
    expect(fromDecimal(new Decimal('3.5'), RoundingMode.HALF_EVEN)).toBe(4n);
    expect(fromDecimal(new Decimal('2.9'), RoundingMode.FLOOR)).toBe(2n);
    expect(fromDecimal(new Decimal('-2.1'), RoundingMode.FLOOR)).toBe(-3n);
    expect(fromDecimal(new Decimal('2.1'), RoundingMode.CEIL)).toBe(3n);
    expect(fromDecimal(new Decimal('-2.9'), RoundingMode.CEIL)).toBe(-2n);
    expect(fromDecimal(new Decimal('2.9'), RoundingMode.DOWN)).toBe(2n);
    expect(fromDecimal(new Decimal('-2.9'), RoundingMode.DOWN)).toBe(-2n);
    expect(fromDecimal(new Decimal('2.1'), RoundingMode.UP)).toBe(3n);
    expect(fromDecimal(new Decimal('-2.1'), RoundingMode.UP)).toBe(-3n);
  });

  it('fromDecimal rejects non-finite values with a MoneyError', () => {
    expect(() => fromDecimal(new Decimal('NaN'))).toThrow(
      'Cannot convert non-finite value NaN to money.',
    );
    expect(() => fromDecimal(new Decimal('Infinity'))).toThrow(
      'Cannot convert non-finite value Infinity to money.',
    );
    expect(() => fromDecimal(new Decimal('-Infinity'))).toThrow(
      'Cannot convert non-finite value -Infinity to money.',
    );
    expect(() => fromDecimal(new Decimal('NaN'))).toThrow(MoneyError);
  });

  it('mulRate and div reject JS number rates and div rejects zero', () => {
    // @ts-expect-error — the type forbids numbers; the runtime guard backs it up.
    expect(() => mulRate(paise(10000n), 0.12)).toThrow(
      'Rates must be Decimal or string, never a JS number (float creep). Write "0.12", not 0.12.',
    );
    // @ts-expect-error — the type forbids numbers; the runtime guard backs it up.
    expect(() => div(paise(10000n), 0.5)).toThrow(
      'Rates must be Decimal or string, never a JS number (float creep). Write "0.12", not 0.12.',
    );
    expect(() => div(paise(10000n), '0')).toThrow('Division by zero in money math.');
    expect(() => div(paise(10000n), new Decimal(0))).toThrow('Division by zero in money math.');
  });

  it('mulRate and div compute exact Decimal results and preserve Decimal rate instances', () => {
    expect(mulRate(paise(10000n), '0.12').toString()).toBe('1200');
    expect(mulRate(paise(10000n), new Decimal('0.125')).toString()).toBe('1250');
    expect(mulRate(paise(10000n), '-0.5').toString()).toBe('-5000');
    expect(div(paise(10000n), '4').toString()).toBe('2500');
    expect(div(paise(10000n), new Decimal('-8')).toString()).toBe('-1250');
    expect(div(paise(10000n), '3').toString()).toBe(new Decimal('10000').div('3').toString());

    class ZeroClaimingRate extends Decimal {
      override isZero(): boolean {
        return true;
      }
    }

    // A Decimal divisor instance must be used as-is, not re-wrapped into a fresh
    // base Decimal (which would lose subclass behavior such as isZero()).
    expect(() => div(paise(10000n), new ZeroClaimingRate('1'))).toThrow(
      'Division by zero in money math.',
    );
    expect(div(paise(10000n), new Decimal('1')).toString()).toBe('10000');
  });

  it('round and rupee/ten-rupee helpers obey explicit modes and negative boundaries', () => {
    expect(round(new Decimal('2.5'))).toBe(3n);
    expect(round(new Decimal('2.5'), RoundingMode.HALF_EVEN)).toBe(2n);
    expect(round(new Decimal('-2.5'))).toBe(-3n);
    expect(roundToRupee(paise(10050n))).toBe(10100n);
    expect(roundToRupee(paise(-10050n))).toBe(-10100n);
    expect(roundToRupee(paise(10001n), RoundingMode.CEIL)).toBe(10100n);
    expect(roundToRupee(paise(10099n), RoundingMode.FLOOR)).toBe(10000n);
    expect(roundToTenRupees(paise(150500n))).toBe(151000n);
    expect(roundToTenRupees(paise(150499n))).toBe(150000n);
    expect(roundToTenRupees(paise(-150500n))).toBe(-151000n);
    expect(roundToTenRupees(paise(150001n), RoundingMode.CEIL)).toBe(151000n);
    expect(roundToTenRupees(paise(150999n), RoundingMode.FLOOR)).toBe(150000n);
    expect(roundDecimalToRupee(new Decimal('10049.6'))).toBe(10000n);
    expect(roundDecimalToRupee(new Decimal('10050'))).toBe(10100n);
    expect(roundDecimalToRupee(new Decimal('-10050'))).toBe(-10100n);
    expect(roundDecimalToRupee(new Decimal('10001'), RoundingMode.CEIL)).toBe(10100n);
    expect(roundDecimalToTenRupees(new Decimal('150500'))).toBe(151000n);
    expect(roundDecimalToTenRupees(new Decimal('150499'))).toBe(150000n);
    expect(roundDecimalToTenRupees(new Decimal('150001'), RoundingMode.CEIL)).toBe(151000n);
    expect(roundDecimalToTenRupees(new Decimal('-150500'))).toBe(-151000n);
  });

  it('sum, abs, isNegative and compare cover zero, positive and negative boundaries', () => {
    expect(sum([])).toBe(0n);
    expect(sum([paise(100n), paise(-30n), paise(5n)])).toBe(75n);
    expect(abs(paise(-5050n))).toBe(5050n);
    expect(abs(paise(0n))).toBe(0n);
    expect(abs(paise(5050n))).toBe(5050n);
    expect(isNegative(paise(-1n))).toBe(true);
    expect(isNegative(paise(0n))).toBe(false);
    expect(isNegative(paise(1n))).toBe(false);
    expect(compare(paise(1n), paise(2n))).toBe(-1);
    expect(compare(paise(2n), paise(1n))).toBe(1);
    expect(compare(paise(2n), paise(2n))).toBe(0);
    expect(compare(paise(-5n), paise(-2n))).toBe(-1);
  });

  it('paiseToRupeeString formats zero, sub-rupee, negative and large amounts without grouping', () => {
    expect(paiseToRupeeString(paise(0n))).toBe('0.00');
    expect(paiseToRupeeString(paise(5n))).toBe('0.05');
    expect(paiseToRupeeString(paise(50n))).toBe('0.50');
    expect(paiseToRupeeString(paise(12345678n))).toBe('123456.78');
    expect(paiseToRupeeString(paise(-5050n))).toBe('-50.50');
    expect(paiseToRupeeString(paise(-5n))).toBe('-0.05');
    expect(paiseToRupeeString(paise(-100n))).toBe('-1.00');
  });

  it('formatINR formats Indian grouping at every digit-length boundary and handles zero/negatives/symbol toggle', () => {
    expect(formatINR(paise(0n))).toBe('₹0.00');
    expect(formatINR(paise(5n))).toBe('₹0.05');
    expect(formatINR(paise(12300n))).toBe('₹123.00');
    expect(formatINR(paise(123400n))).toBe('₹1,234.00');
    expect(formatINR(paise(1234500n))).toBe('₹12,345.00');
    expect(formatINR(paise(12345600n))).toBe('₹1,23,456.00');
    expect(formatINR(paise(123456700n))).toBe('₹12,34,567.00');
    expect(formatINR(paise(-5050n))).toBe('-₹50.50');
    expect(formatINR(paise(12345678n), false)).toBe('1,23,456.78');
    expect(formatINR(paise(-5050n), false)).toBe('-50.50');
    expect(formatINR(paise(-100n), false)).toBe('-1.00');
  });

  it('exports the configured Decimal constructor and paise constants', () => {
    expect(PAISE_PER_RUPEE).toBe(100n);
    expect(PAISE_PER_TEN_RUPEES).toBe(1000n);
    // F-25: package-private Decimal.clone, not the mutable global constructor.
    expect(Decimal).not.toBe(DecimalDefault);
    expect(new Decimal('1') instanceof DecimalDefault).toBe(true);
    expect(Decimal.precision).toBe(50);
    expect(Decimal.rounding).toBe(DecimalDefault.ROUND_HALF_UP);
  });
});
