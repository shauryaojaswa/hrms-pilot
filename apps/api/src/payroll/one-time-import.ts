/**
 * One-time entries UPLOAD parser (O5) — pure and deterministic.
 *
 * Two sheet shapes are recognised by header labels, never by sheet name:
 *
 *  1. WIDE (the owner's register columns): an employee code column plus one
 *     or more recognised one-time columns:
 *       Incentive              -> code INCENTIVE, kind EARNING, character SPECIAL_ALLOWANCE
 *       Travel Reim / ...ment  -> code TRAVEL_REIMBURSEMENT, kind EARNING, character REIMBURSEMENT
 *       Advance                -> code ADVANCE, kind DEDUCTION
 *       Other deduction        -> code OTHER_DEDUCTION, kind DEDUCTION
 *     A blank cell in a wide one-time column means "nothing this period for
 *     this employee" — that column is OMITTED for that row, never read as 0.
 *
 *  2. LONG (one entry per row): employee code column, entry code, amount
 *     (rupees), plus kind (EARNING/DEDUCTION; defaults from a defaultKind
 *     option or rejects if absent), optional label, wage character and remark.
 *
 * Rules:
 *  - money is parsed with `parseMoneyCell` (BigInt string arithmetic, exact
 *    paise); non-positive or non-numeric amounts reject that entry (never
 *    coerced to 0).
 *  - `wageCharacter`, when given, must be a member of `WAGE_CHARACTERS`.
 *  - an entry code must match `^[A-Z][A-Z0-9_]{0,31}$`.
 *  - nothing here touches the database or guesses an employee from a name.
 */
import { normalizeHeader, parseMoneyCell } from '@hrms/importers';
import type { WorkbookCell, WorkbookSheet } from '@hrms/importers';
import { WAGE_CHARACTERS } from '../employees/employees.validation.js';

const ENTRY_CODE = /^[A-Z][A-Z0-9_]{0,31}$/;

const EMP_CODE_HEADERS = [
  'emp code', 'employee code', 'update emp code', 'empcode', 'employee id', 'code',
];

interface WideSpec {
  header: string;
  code: string;
  label: string;
  kind: 'EARNING' | 'DEDUCTION';
  wageCharacter?: string;
}

const WIDE_SPECS: readonly WideSpec[] = [
  { header: 'incentive', code: 'INCENTIVE', label: 'Incentive', kind: 'EARNING', wageCharacter: 'SPECIAL_ALLOWANCE' },
  { header: 'travel reim', code: 'TRAVEL_REIMBURSEMENT', label: 'Travel Reimbursement', kind: 'EARNING', wageCharacter: 'REIMBURSEMENT' },
  { header: 'travel reimbursement', code: 'TRAVEL_REIMBURSEMENT', label: 'Travel Reimbursement', kind: 'EARNING', wageCharacter: 'REIMBURSEMENT' },
  { header: 'advance', code: 'ADVANCE', label: 'Advance', kind: 'DEDUCTION' },
  { header: 'other deduction', code: 'OTHER_DEDUCTION', label: 'Other deduction', kind: 'DEDUCTION' },
];

export interface ParsedOneTimeItem {
  code: string;
  label: string;
  kind: 'EARNING' | 'DEDUCTION';
  amountPaisa: string;
  wageCharacter: string | null;
  note: string | null;
  column: string;
}

export interface ParsedOneTimeRow {
  row: number;
  employeeCode: string;
  items: ParsedOneTimeItem[];
  errors: Array<{ code: string; column: string | null; message: string }>;
}

export interface OneTimeSheetParseResult {
  kind: 'WIDE' | 'LONG';
  headerRow: number;
  items: ParsedOneTimeRow[];
  sheetIssues: Array<{ code: string; message: string }>;
  skippedBlankRows: number;
}

function text(cell: WorkbookCell | undefined): string {
  return (cell?.text ?? '').trim();
}

function findHeader(
  sheet: WorkbookSheet,
): { index: number; headers: string[]; empCol: number; mode: 'WIDE' | 'LONG' } | null {
  for (let i = 0; i < Math.min(15, sheet.rows.length); i += 1) {
    const headers = (sheet.rows[i] ?? []).map((c) => normalizeHeader(c?.raw));
    const empCol = headers.findIndex((h) => h && EMP_CODE_HEADERS.includes(h));
    if (empCol < 0) continue;
    const hasWide = headers.some((h) => WIDE_SPECS.some((s) => s.header === h));
    const hasAmount = headers.some((h) => h === 'amount' || h === 'amount inr' || h === 'amount rs');
    if (hasWide) return { index: i, headers, empCol, mode: 'WIDE' };
    if (hasAmount) return { index: i, headers, empCol, mode: 'LONG' };
  }
  return null;
}

export function parseOneTimeSheet(
  sheet: WorkbookSheet,
  options: { defaultKind?: 'EARNING' | 'DEDUCTION'; defaultWageCharacter?: string } = {},
): OneTimeSheetParseResult {
  const layout = findHeader(sheet);
  if (!layout) {
    return {
      kind: 'WIDE',
      headerRow: 0,
      items: [],
      sheetIssues: [
        {
          code: 'NO_ONE_TIME_HEADER',
          message: 'no sheet header row carried an employee code column and either one-time columns (Incentive, Travel Reim, Advance) or an Amount column',
        },
      ],
      skippedBlankRows: 0,
    };
  }

  const defaultWageCharacter = options.defaultWageCharacter ?? 'SPECIAL_ALLOWANCE';
  if (!WAGE_CHARACTERS.has(defaultWageCharacter)) {
    return {
      kind: layout.mode,
      headerRow: layout.index + 1,
      items: [],
      sheetIssues: [{ code: 'WAGE_CHARACTER_INVALID', message: 'defaultWageCharacter is not a valid wage character' }],
      skippedBlankRows: 0,
    };
  }

  const h = layout.headers;
  const findCol = (names: string[]) => h.findIndex((x) => names.includes(x));
  const entryCodeCol = findCol(['entry code', 'entry_code']);
  const altCodeCol = entryCodeCol >= 0 ? entryCodeCol : h.findIndex((x, i) => x === 'code' && i !== layout.empCol);
  const labelCol = findCol(['label', 'description', 'head']);
  const kindCol = findCol(['kind', 'entry kind', 'type']);
  const amountCol = findCol(['amount', 'amount inr', 'amount rs']);
  const wcCol = findCol(['wage character', 'wage_character', 'character']);
  const noteCol = findCol(['remark', 'remarks', 'note', 'notes', 'reason']);

  const items: ParsedOneTimeRow[] = [];
  let skippedBlankRows = 0;

  for (let r = layout.index + 1; r < sheet.rows.length; r += 1) {
    const cells = sheet.rows[r] ?? [];
    const rowNumber = r + 1;
    const employeeCode = text(cells[layout.empCol]);
    const parsedItems: ParsedOneTimeItem[] = [];
    const errors: ParsedOneTimeRow['errors'] = [];

    if (layout.mode === 'WIDE') {
      for (const spec of WIDE_SPECS) {
        const c = h.findIndex((x) => x === spec.header);
        if (c < 0) continue;
        // Only the first mapped column for a given code is read (a duplicate
        // or synonym header never writes the same money twice).
        if (parsedItems.some((p) => p.code === spec.code)) continue;
        const cell = cells[c];
        if (!cell || cell.kind === 'EMPTY' || text(cell) === '') continue;
        const money = parseMoneyCell(cell.raw ?? text(cell));
        if (money.status !== 'OK' || !money.paise || BigInt(money.paise) <= 0n) {
          errors.push({
            code: 'AMOUNT_INVALID',
            column: spec.header,
            message: 'A one-time entry amount must be a positive rupee amount with at most two decimals.',
          });
          continue;
        }
        parsedItems.push({
          code: spec.code,
          label: spec.label,
          kind: spec.kind,
          amountPaisa: money.paise,
          wageCharacter: spec.kind === 'EARNING' ? spec.wageCharacter ?? defaultWageCharacter : null,
          note: null,
          column: spec.header,
        });
      }
      if (parsedItems.length === 0 && errors.length === 0) {
        // Sparse wide sheet: no one-time amounts on this employee row — skip, counted.
        skippedBlankRows += 1;
        continue;
      }
    } else {
      const rowBlank = cells.every((c) => c.kind === 'EMPTY' || text(c) === '');
      if (rowBlank) {
        skippedBlankRows += 1;
        continue;
      }
      const codeRaw = text(cells[altCodeCol]).toUpperCase().replace(/\s+/g, '_');
      const code = ENTRY_CODE.test(codeRaw) ? codeRaw : null;
      if (!code) {
        errors.push({ code: 'ENTRY_CODE_INVALID', column: h[altCodeCol] ?? 'code', message: 'Entry code is required and must be letters, digits and underscores (max 32 chars).' });
      }
      const amountRaw = cells[amountCol]?.raw ?? null;
      const money = amountRaw === null || text(cells[amountCol]) === ''
        ? { status: 'EMPTY' as const, paise: null }
        : parseMoneyCell(amountRaw ?? text(cells[amountCol]));
      if (money.status !== 'OK' || !money.paise || BigInt(money.paise) <= 0n) {
        errors.push({ code: 'AMOUNT_INVALID', column: 'Amount', message: 'Amount must be a positive rupee value with at most two decimals.' });
      }
      const kindRaw = text(cells[kindCol]).toUpperCase() || (options.defaultKind ?? '');
      if (kindRaw !== 'EARNING' && kindRaw !== 'DEDUCTION') {
        errors.push({ code: 'KIND_INVALID', column: h[kindCol] ?? null, message: 'kind must be EARNING or DEDUCTION (or supplied as defaultKind).' });
      }
      const wcRaw = text(cells[wcCol]).toUpperCase();
      if (wcRaw && kindRaw === 'EARNING' && !WAGE_CHARACTERS.has(wcRaw)) {
        errors.push({ code: 'WAGE_CHARACTER_INVALID', column: h[wcCol] ?? null, message: 'wage character is not a recognised wage character.' });
      }
      if (code && money.paise && (kindRaw === 'EARNING' || kindRaw === 'DEDUCTION')) {
        const label = labelCol >= 0 && text(cells[labelCol]) ? text(cells[labelCol]).slice(0, 120) : codeRaw.slice(0, 120);
        parsedItems.push({
          code,
          label,
          kind: kindRaw,
          amountPaisa: money.paise,
          wageCharacter: kindRaw === 'DEDUCTION' ? null : wcRaw || defaultWageCharacter,
          note: noteCol >= 0 && text(cells[noteCol]) ? text(cells[noteCol]).slice(0, 500) : null,
          column: h[amountCol] ?? 'Amount',
        });
      }
    }

    if (!employeeCode && parsedItems.length === 0 && errors.length === 0) {
      skippedBlankRows += 1;
      continue;
    }
    if (!employeeCode) {
      errors.push({ code: 'CODE_MISSING', column: h[layout.empCol] ?? null, message: 'This row carries no employee code and is never matched by name.' });
    }
    items.push({ row: rowNumber, employeeCode, items: parsedItems, errors });
  }

  const hasSheetFatal =
    layout.mode === 'LONG' && (altCodeCol < 0 || amountCol < 0);
  if (hasSheetFatal) {
    return {
      kind: 'LONG',
      headerRow: layout.index + 1,
      items: [],
      sheetIssues: [{ code: 'LONG_COLUMNS_MISSING', message: 'a long one-time sheet needs entry code and Amount columns alongside the employee code' }],
      skippedBlankRows,
    };
  }

  return { kind: layout.mode, headerRow: layout.index + 1, items, sheetIssues: [], skippedBlankRows };
}
