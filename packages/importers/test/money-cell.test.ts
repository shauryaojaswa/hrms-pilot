import { describe, expect, it } from 'vitest';
import { parseMoneyCell } from '../src/money.js';

describe('money cell: the empty cell', () => {
  const empties: Array<[string, unknown]> = [
    ['null', null],
    ['undefined', undefined],
    ['an empty string', ''],
    ['a string of spaces', '   '],
  ];

  it.each(empties)('reads %s as EMPTY, with no code', (_label, cell) => {
    const parsed = parseMoneyCell(cell);
    expect(parsed.status).toBe('EMPTY');
    expect(parsed.paise).toBeNull();
    expect(parsed.code).toBeNull();
  });
});

describe('money cell: a number', () => {
  it('reads a number into paise, exactly', () => {
    expect(parseMoneyCell(24000)).toEqual({ paise: '2400000', status: 'OK', code: null });
    expect(parseMoneyCell(24000.5)).toEqual({ paise: '2400050', status: 'OK', code: null });
    expect(parseMoneyCell(0)).toEqual({ paise: '0', status: 'OK', code: null });
  });

  it('refuses a number with more than two decimals', () => {
    const parsed = parseMoneyCell(24000.505);
    expect(parsed.status).toBe('INVALID');
    expect(parsed.code).toBe('MONEY_PRECISION');
    expect(parsed.paise).toBeNull();
  });

  it('refuses a negative amount', () => {
    const parsed = parseMoneyCell(-100);
    expect(parsed.status).toBe('INVALID');
    expect(parsed.code).toBe('MONEY_NEGATIVE');
    expect(parsed.paise).toBeNull();
  });

  it('refuses a number that is not a number', () => {
    expect(parseMoneyCell(Number.NaN).code).toBe('MONEY_FORMAT');
    expect(parseMoneyCell(Number.POSITIVE_INFINITY).code).toBe('MONEY_FORMAT');
  });
});

describe('money cell: a text', () => {
  const amounts: Array<[string, string]> = [
    ['24000', '2400000'],
    ['24000.5', '2400050'],
    ['24000.50', '2400050'],
    ['24,000', '2400000'],
    ['1,23,456.78', '12345678'],
    ['₹24,000.50', '2400050'],
    ['₹ 24000', '2400000'],
    ['Rs 24000', '2400000'],
    ['Rs. 24,000.50', '2400050'],
    ['INR 24000', '2400000'],
    ['  24000  ', '2400000'],
  ];

  it.each(amounts)('reads %s as %s paise', (text, paise) => {
    const parsed = parseMoneyCell(text);
    expect(parsed.status).toBe('OK');
    expect(parsed.paise).toBe(paise);
    expect(parsed.code).toBeNull();
  });

  it('reads a big amount without losing a paisa', () => {
    // A float would lose the last digit of a number this size.
    expect(parseMoneyCell('12345678901234.56').paise).toBe('1234567890123456');
    expect(parseMoneyCell('12345678901234.56').status).toBe('OK');
  });

  it('refuses a text with more than two decimals', () => {
    const parsed = parseMoneyCell('24000.505');
    expect(parsed.status).toBe('INVALID');
    expect(parsed.code).toBe('MONEY_PRECISION');
    expect(parsed.paise).toBeNull();
  });

  it('refuses a formula', () => {
    for (const text of ['=24000', '+24000', '@24000', '- 24000', '-=24000']) {
      const parsed = parseMoneyCell(text);
      expect(parsed.status).toBe('INVALID');
      expect(parsed.code).toBe('MONEY_FORMULA');
      expect(parsed.paise).toBeNull();
    }
  });

  it('refuses a negative amount', () => {
    const parsed = parseMoneyCell('-24000');
    expect(parsed.status).toBe('INVALID');
    expect(parsed.code).toBe('MONEY_NEGATIVE');
    expect(parsed.paise).toBeNull();
  });

  it('refuses a text that is not an amount', () => {
    for (const text of ['abc', '24,000.5.5', '24000 rupees', '12%']) {
      const parsed = parseMoneyCell(text);
      expect(parsed.status).toBe('INVALID');
      expect(parsed.code).toBe('MONEY_FORMAT');
      expect(parsed.paise).toBeNull();
    }
  });

  it('refuses a cell that holds neither text nor a number', () => {
    expect(parseMoneyCell(true).code).toBe('MONEY_FORMAT');
    expect(parseMoneyCell({}).code).toBe('MONEY_FORMAT');
  });
});

describe('money cell: the old helpers still work', () => {
  it('leaves rupeesToPaiseExact, isPaiseColumn and isPaiseString alone', async () => {
    const money = await import('../src/money.js');
    expect(money.rupeesToPaiseExact('24000.50')).toBe('2400050');
    expect(money.rupeesToPaiseExact('not an amount')).toBeNull();
    expect(money.isPaiseColumn('hra_monthly_rent_paisa')).toBe(true);
    expect(money.isPaiseColumn('basic')).toBe(false);
    expect(money.isPaiseString(' 2400 ')).toBe(true);
    expect(money.isPaiseString('2400.50')).toBe(false);
  });
});

describe('money cell: the raw text never travels', () => {
  it('carries a fixed machine code and nothing else', () => {
    for (const text of ['=24000', 'abc', '-24000', '24000.505']) {
      const parsed = parseMoneyCell(text);
      // The cell's own text is nowhere in the result.
      expect(JSON.stringify(parsed)).not.toContain(text);
    }
  });
});
