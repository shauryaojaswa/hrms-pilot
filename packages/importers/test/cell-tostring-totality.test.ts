/**
 * Pure unit tests: `cellToString` is total — it never throws on any `unknown`
 * cell value (Invalid Date, null-prototype objects, throwing coercion hooks),
 * matching the tolerance already in `workbook.ts` `safeText` / `classifyCell`.
 */
import { describe, expect, it } from 'vitest';
import { cellToString, sheetToRecords } from '../src/xlsx.js';

describe('cellToString totality', () => {
  it('returns empty string for an Invalid Date instead of throwing RangeError', () => {
    expect(cellToString(new Date(NaN))).toBe('');
  });

  it('returns empty string for null-prototype and non-primitive-coercible objects instead of throwing TypeError', () => {
    expect(cellToString(Object.create(null))).toBe('');
    expect(cellToString({ toString: 1, valueOf: 2 })).toBe('');
    expect(cellToString({ [Symbol.toPrimitive]() { throw new Error('coerce boom'); } })).toBe('');
  });

  it('survives a Proxy with hostile traps', () => {
    const hostile = new Proxy({}, {
      getPrototypeOf() { throw new Error('proto trap'); },
      get() { throw new Error('get trap'); },
    });
    expect(() => cellToString(hostile)).not.toThrow();
    expect(cellToString(hostile)).toBe('');
  });

  it('sheetToRecords never throws when a row contains hostile cells and keeps non-empty rows', () => {
    const recs = sheetToRecords([
      ['Emp Code', 'Name', 'DOB'],
      ['E0', new Date(NaN), Object.create(null)], // hostile cells -> '', non-hostile code kept
      ['E1', 'Synth Person', new Date(Date.UTC(1990, 5, 15))],
      [Object.create(null), new Date(NaN), '2024-01-01'], // hostile code cell -> '', date cell kept
    ]);
    expect(recs).toHaveLength(3);
    expect(recs[0]).toEqual({ 'Emp Code': 'E0', Name: '', DOB: '' });
    expect(recs[1]).toEqual({ 'Emp Code': 'E1', Name: 'Synth Person', DOB: '1990-06-15' });
    expect(recs[2]).toEqual({ 'Emp Code': '', Name: '', DOB: '2024-01-01' });
    // All-empty converted rows are still skipped by documented design.
    expect(sheetToRecords([['A'], [new Date(NaN)]])).toEqual([]);
  });

  it('preserves exact conversions for ordinary spreadsheet values', () => {
    expect(cellToString(null)).toBe('');
    expect(cellToString(undefined)).toBe('');
    expect(cellToString(true)).toBe('true');
    expect(cellToString(false)).toBe('false');
    expect(cellToString(12500)).toBe('12500');
    expect(cellToString(12.34)).toBe('12.34');
    expect(cellToString(NaN)).toBe('');
    expect(cellToString(Infinity)).toBe('');
    expect(cellToString(new Date(Date.UTC(2024, 1, 29, 23, 30)))).toBe('2024-02-29');
    expect(cellToString('  ABC  ')).toBe('ABC');
  });
});
