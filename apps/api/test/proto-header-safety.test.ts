/**
 * Header `__proto__` must round-trip as an own data property — never invoke
 * Object.prototype's prototype setter and silently drop the cell value.
 * Pure in-memory unit test (no DB, no network, 100% synthetic strings).
 */
import { describe, expect, it } from 'vitest';
import { sheetToRecords, toObjects } from '../../../packages/importers/src/index.js';
import { parseCsvLocal } from '../src/attendance/attendance.service.js';

const HEADERS = ['__proto__', 'constructor', 'prototype', 'Employee Name'];
const ROW = ['__proto cell value', 'ctor cell value', 'proto name cell value', 'Synth Name'];

function assertOwnDataRoundTrip(rec: Record<string, string>, values: string[]): void {
  expect(Object.getPrototypeOf(rec)).toBe(Object.prototype);
  expect(Object.prototype.hasOwnProperty.call(rec, '__proto__')).toBe(true);
  expect(rec['__proto__']).toBe(values[0]);
  expect(rec['constructor']).toBe(values[1]);
  expect(rec['prototype']).toBe(values[2]);
  expect(rec['Employee Name']).toBe(values[3]);
  expect(Object.keys(rec).sort()).toEqual([...HEADERS].sort());
  for (const v of values) expect(Object.values(rec)).toContain(v);
  // Spread copy (used downstream by callers) preserves '__proto__' as own key too.
  const spread = { ...rec };
  expect(Object.getOwnPropertyDescriptor(spread, '__proto__')?.value).toBe(values[0]);
  expect(Object.getPrototypeOf(spread)).toBe(Object.prototype);
  // Global Object.prototype never polluted.
  expect((Object.prototype as Record<string, unknown>)['polluted']).toBeUndefined();
}

describe('spreadsheet/CSV header "__proto__" safety', () => {
  it('sheetToRecords keeps "__proto__" as an own string data property without prototype mutation', () => {
    const recs = sheetToRecords([HEADERS, ROW]);
    expect(recs).toHaveLength(1);
    assertOwnDataRoundTrip(recs[0]!, ROW);
  });

  it('toObjects keeps "__proto__" as an own string data property', () => {
    const { records } = toObjects([HEADERS, ROW]);
    expect(records).toHaveLength(1);
    assertOwnDataRoundTrip(records[0]!, ROW);
  });

  it('parseCsvLocal keeps "__proto__" as an own string data property and never drops single-value rows', () => {
    // Row where ONLY the __proto__ column is non-empty must not be filtered out as an empty row.
    const singleCol = '__proto__\n"non-empty proto value"\n';
    const p1 = parseCsvLocal(singleCol);
    expect(p1.records).toHaveLength(1);
    expect(p1.records[0]!['__proto__']).toBe('non-empty proto value');
    expect(Object.getPrototypeOf(p1.records[0]!)).toBe(Object.prototype);

    const csv = `${HEADERS.join(',')}\n${ROW.join(',')}\n`;
    const { records } = parseCsvLocal(csv);
    expect(records).toHaveLength(1);
    assertOwnDataRoundTrip(records[0]!, ROW);
  });
});
