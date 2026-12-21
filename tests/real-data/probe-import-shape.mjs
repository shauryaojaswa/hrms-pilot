/**
 * What does a workbook's attendance sheet look like to OUR importer?
 *
 * The client sends wide attendance workbooks: one row per employee, a column
 * per day. Our attendance import is long: one row per employee per day. This
 * probe reads a workbook's headers exactly as the importer does and prints the
 * SHAPE - never an employee value - so the two can be compared.
 *
 *   npx tsx tests/real-data/probe-import-shape.mjs <file.xlsx> [sheet]
 *
 * It prints nothing about the people in the file.
 */
import { readSheetContents } from '@hrms/importers';

// The installed read-excel-file does not export a sheet lister, so the sheet is
// a parameter. A workbook with several sheets: the caller names the one.

const file = process.argv[2];
if (!file) {
  console.error('usage: probe-import-shape.mjs <file.xlsx> [sheet]');
  process.exit(2);
}
const sheet = process.argv[3] ?? undefined;

const { headers } = await readSheetContents(file, sheet);
const normalised = headers.map((h) => String(h).trim().toLowerCase().replace(/[\s_]/g, ''));
const has = (n) => normalised.includes(n);

console.log('header count:', headers.length);
console.log('first 8 headers:', headers.slice(0, 8).map(String).join(' | '));
console.log('last 8 headers :', headers.slice(-8).map(String).join(' | '));
console.log('');
console.log('the importer requires:');
console.log('  employee_code ->', has('employeecode'));
console.log('  date          ->', has('date'));
console.log('  status        ->', has('status'));
