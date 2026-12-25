import { describe, expect, it } from 'vitest';
import {
  isPaiseColumn,
  isPaiseString,
  parseMoneyCell,
  rupeesToPaiseExact,
} from '../src/money.js';

describe('money.ts surviving mutants: rupeesToPaiseExact', () => {
  it('keeps currency stripping anchored to the start and end of the match', () => {
    // An inner rupee sign must not be removed and turn "12₹34" into "1234".
    expect(rupeesToPaiseExact('12₹34')).toBeNull();
    expect(rupeesToPaiseExact(' 12₹34 ')).toBeNull();
    // Only decoration around the amount is stripped.
    expect(rupeesToPaiseExact('₹150.25')).toBe('15025');
    expect(rupeesToPaiseExact('₹ 100 ')).toBe('10000');
    expect(rupeesToPaiseExact('  ₹24,000.50  ')).toBe('2400050');
  });

  it('requires the whole cleaned text to be an amount', () => {
    // A missing start anchor would accept an amount suffix such as "+123".
    expect(rupeesToPaiseExact('abc123')).toBeNull();
    expect(rupeesToPaiseExact('+123')).toBeNull();
    // A missing end anchor would accept a truncated prefix such as "123.45" or "12.34".
    expect(rupeesToPaiseExact('123.45abc')).toBeNull();
    expect(rupeesToPaiseExact('12.345')).toBeNull();
    expect(rupeesToPaiseExact('123abc')).toBeNull();
  });

  it('handles plain integers, decimals, negatives and Indian grouping', () => {
    expect(rupeesToPaiseExact('100')).toBe('10000');
    expect(rupeesToPaiseExact('0')).toBe('0');
    expect(rupeesToPaiseExact('1.5')).toBe('150');
    expect(rupeesToPaiseExact('1,23,456.78')).toBe('12345678');
    expect(rupeesToPaiseExact('-150.25')).toBe('-15025');
  });
});

describe('money.ts surviving mutants: isPaiseColumn', () => {
  it('trims the header before checking the suffix', () => {
    expect(isPaiseColumn('  HRA_MONTHLY_PAISA  ')).toBe(true);
    expect(isPaiseColumn('  rentPaise  ')).toBe(true);
    expect(isPaiseColumn('  basic  ')).toBe(false);
  });

  it('requires paisa/paise to be a real suffix, not a substring', () => {
    // First regex (/_pais[ae]$/i) must be anchored at the end.
    expect(isPaiseColumn('in_paisa_total')).toBe(false);
    expect(isPaiseColumn('x_paise_extra')).toBe(false);
    // Second regex (/Pais[ae]$/) must be anchored at the end.
    expect(isPaiseColumn('fooPaiseExtra')).toBe(false);
  });

  it('accepts both spellings in camelCase and rejects other trailing letters', () => {
    expect(isPaiseColumn('incomePaise')).toBe(true);
    expect(isPaiseColumn('incomePaisa')).toBe(true);
    expect(isPaiseColumn('incomePaiso')).toBe(false);
    expect(isPaiseColumn('fooPaiso')).toBe(false);
  });

  it('covers snake_case and camelCase paisa/paise headers', () => {
    expect(isPaiseColumn('x_paisa')).toBe(true);
    expect(isPaiseColumn('x_paise')).toBe(true);
    expect(isPaiseColumn('xPaise')).toBe(true);
    expect(isPaiseColumn('xPaisa')).toBe(true);
    expect(isPaiseColumn('hra_monthly_rent_paisa')).toBe(true);
    expect(isPaiseColumn('previous_employer_income_paisa')).toBe(true);
  });
});

describe('money.ts surviving mutants: isPaiseString', () => {
  it('accepts trimmed signed integer strings and rejects everything else', () => {
    expect(isPaiseString('12345')).toBe(true);
    expect(isPaiseString('-50')).toBe(true);
    expect(isPaiseString('  99  ')).toBe(true);
    expect(isPaiseString('  -0  ')).toBe(true);
    expect(isPaiseString('1.50')).toBe(false);
    expect(isPaiseString('abc')).toBe(false);
    expect(isPaiseString('')).toBe(false);
    expect(isPaiseString('+5')).toBe(false);
  });
});

describe('money.ts surviving mutants: parseMoneyCell numbers', () => {
  it('returns the exact decimal amount rather than the float fallback', () => {
    expect(parseMoneyCell(1500)).toEqual({ paise: '150000', status: 'OK', code: null });
    expect(parseMoneyCell(12.5)).toEqual({ paise: '1250', status: 'OK', code: null });
    // The float fallback rounds these a paisa apart from the exact decimal result.
    expect(parseMoneyCell(90071992547409.9)).toEqual({
      paise: '9007199254740990',
      status: 'OK',
      code: null,
    });
    expect(parseMoneyCell(123456789012345.67)).toEqual({
      paise: '12345678901234567',
      status: 'OK',
      code: null,
    });
  });

  it('accepts floating-point noise only through the fallback path', () => {
    expect(parseMoneyCell(0.1 + 0.2)).toEqual({ paise: '30', status: 'OK', code: null });
  });

  it('keeps the tolerance comparison strict at 1e-6', () => {
    // 1e-8 * 100 is exactly 1e-6; the source accepts it because it uses > 1e-6.
    expect(parseMoneyCell(1e-8)).toEqual({ paise: '0', status: 'OK', code: null });
    expect(parseMoneyCell(9.999999999999999e-9)).toEqual({
      paise: '0',
      status: 'OK',
      code: null,
    });
  });

  it('rejects a finite number whose scaled value overflows to Infinity', () => {
    expect(parseMoneyCell(1e307)).toEqual({
      paise: null,
      status: 'INVALID',
      code: 'MONEY_PRECISION',
    });
  });
});

describe('money.ts surviving mutants: parseMoneyCell text', () => {
  it('trims outer whitespace around decorated text before stripping currency', () => {
    expect(parseMoneyCell('   ₹1,000.50   ')).toEqual({
      paise: '100050',
      status: 'OK',
      code: null,
    });
    expect(parseMoneyCell('   Rs 200   ')).toEqual({ paise: '20000', status: 'OK', code: null });
  });

  it('strips a trailing currency token only at the end', () => {
    expect(parseMoneyCell('24000 INR')).toEqual({ paise: '2400000', status: 'OK', code: null });
    expect(parseMoneyCell('24000 rs.')).toEqual({ paise: '2400000', status: 'OK', code: null });
    expect(parseMoneyCell('24,000 ₹')).toEqual({ paise: '2400000', status: 'OK', code: null });
    expect(parseMoneyCell('  100 inr  ')).toEqual({ paise: '10000', status: 'OK', code: null });
  });

  it('does not strip a currency token found in the middle of the text', () => {
    expect(parseMoneyCell('1rs2')).toEqual({
      paise: null,
      status: 'INVALID',
      code: 'MONEY_FORMAT',
    });
    expect(parseMoneyCell('12Rs34')).toEqual({
      paise: null,
      status: 'INVALID',
      code: 'MONEY_FORMAT',
    });
    expect(parseMoneyCell('1rs.2')).toEqual({
      paise: null,
      status: 'INVALID',
      code: 'MONEY_FORMAT',
    });
    expect(parseMoneyCell('100 rs 200')).toEqual({
      paise: null,
      status: 'INVALID',
      code: 'MONEY_FORMAT',
    });
  });

  it('distinguishes a leading-minus formula from a negative amount', () => {
    expect(parseMoneyCell('--5')).toEqual({
      paise: null,
      status: 'INVALID',
      code: 'MONEY_FORMULA',
    });
    expect(parseMoneyCell('-abc')).toEqual({
      paise: null,
      status: 'INVALID',
      code: 'MONEY_FORMULA',
    });
    expect(parseMoneyCell('-150')).toEqual({
      paise: null,
      status: 'INVALID',
      code: 'MONEY_NEGATIVE',
    });
  });

  it('reports text that is only currency decoration as MONEY_FORMAT', () => {
    expect(parseMoneyCell('₹')).toEqual({
      paise: null,
      status: 'INVALID',
      code: 'MONEY_FORMAT',
    });
    expect(parseMoneyCell('Rs.')).toEqual({
      paise: null,
      status: 'INVALID',
      code: 'MONEY_FORMAT',
    });
    expect(parseMoneyCell('Rs.  ')).toEqual({
      paise: null,
      status: 'INVALID',
      code: 'MONEY_FORMAT',
    });
    expect(parseMoneyCell('₹,')).toEqual({
      paise: null,
      status: 'INVALID',
      code: 'MONEY_FORMAT',
    });
  });

  it('rejects cells that are neither string nor number', () => {
    expect(parseMoneyCell(true)).toEqual({
      paise: null,
      status: 'INVALID',
      code: 'MONEY_FORMAT',
    });
    expect(parseMoneyCell({})).toEqual({
      paise: null,
      status: 'INVALID',
      code: 'MONEY_FORMAT',
    });
    expect(parseMoneyCell(['1', '2'])).toEqual({
      paise: null,
      status: 'INVALID',
      code: 'MONEY_FORMAT',
    });
  });
});
