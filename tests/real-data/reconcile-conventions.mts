/**
 * REAL-WORKBOOK CONVENTION RECONCILIATION (brief O9 acceptance harness).
 *
 * Run locally (never in CI):
 *   REAL_DATA_DIR=<folder with the 7 payroll workbooks> \
 *     node --import tsx tests/real-data/reconcile-conventions.mts
 *
 * PRIVACY: reads the owner's workbooks where they live (`REAL_DATA_DIR`,
 * default `%USERPROFILE%/Downloads`), never copies them into the repository,
 * never writes them to a database, and prints ONLY aggregate counts and
 * (workbook, sheet, Excel row) references. No name, employee code, identifier
 * or rupee/paise amount is ever printed.
 */
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import readXlsxFile from 'read-excel-file/node';
import { readWorkbook, type WorkbookSheet } from '../../packages/importers/src/index.js';
import {
  VERIFIED_RULE_PACKS,
} from '../../packages/payroll-engine/src/index.js';
import {
  detectWideAttendanceSheet,
  readWideAttendance,
} from '../../apps/api/src/attendance/wide-attendance.js';
import {
  OWNER_FIXED_SLOTS,
  parseRupeesExactToPaise,
  runConventionReconciliation,
  type ReconcileCanonicalRow,
} from '../../packages/payroll-engine/src/convention-reconcile.js';

const WORKBOOKS = [
  '01-Core - Final.xlsx',
  '02-PR WB Nov.xlsx',
  '03-UH.xlsx',
  '04-Mee Mee.xlsx',
  '05-PR JH.xlsx',
  'UH Delhi.xlsx',
  'UH sonipat.xlsx',
];

const STATE_CODES: Record<string, string> = {
  delhi: 'DL',
  'west bengal': 'WB',
  up: 'UP',
  'uttar pradesh': 'UP',
  haryana: 'HR',
  jharkhand: 'JH',
  tamilnadu: 'TN',
  'tamil nadu': 'TN',
};

const MONTH_NAMES: Record<string, number> = {
  jan: 1, january: 1, feb: 2, february: 2, mar: 3, march: 3, apr: 4, april: 4,
  may: 5, jun: 6, june: 6, jul: 7, july: 7, aug: 8, august: 8, sep: 9, sept: 9,
  september: 9, oct: 10, october: 10, nov: 11, november: 11, dec: 12, december: 12,
};

const norm = (v: unknown) => String(v ?? '').toLowerCase().replace(/[^a-z0-9]/g, '');

const moneyHygiene = { subPaisaCellsRoundedToPaisa: 0, nonEmptyUnparseableMoneyCells: 0 };

function paiseExact(cell: unknown): string {
  if (cell === null || cell === undefined || cell === '') return '0';
  const parsed = parseRupeesExactToPaise(cell);
  if (parsed.paise === null) {
    moneyHygiene.nonEmptyUnparseableMoneyCells += 1;
    return '0';
  }
  if (parsed.subPaisa) moneyHygiene.subPaisaCellsRoundedToPaisa += 1;
  return parsed.paise;
}

function countExact(cell: unknown): number {
  if (typeof cell === 'number' && Number.isFinite(cell)) return cell;
  const n = Number(String(cell ?? '').trim());
  return Number.isFinite(n) ? n : 0;
}

function periodOfMonthLabel(label: string): { periodStart: string; periodEnd: string; financialYear: string } | null {
  const iso = /^(\d{4})-(\d{2})-(\d{2})/.exec(label.trim());
  let year: number | null = null;
  let month: number | null = null;
  if (iso) {
    year = Number(iso[1]);
    month = Number(iso[2]);
  } else {
    // e.g. "Nov'26"
    const m = /^([A-Za-z]+)'(\d{2})$/.exec(label.trim());
    if (!m) return null;
    month = MONTH_NAMES[m[1]!.toLowerCase()] ?? null;
    year = 2000 + Number(m[2]);
  }
  if (!year || !month || month < 1 || month > 12) return null;
  const last = new Date(Date.UTC(year, month, 0)).getUTCDate();
  const pad = (n: number) => String(n).padStart(2, '0');
  const periodStart = `${year}-${pad(month)}-01`;
  const periodEnd = `${year}-${pad(month)}-${pad(last)}`;
  const financialYear = month >= 4 ? `${year}-${pad((year + 1) % 100)}` : `${year - 1}-${pad(year % 100)}`;
  return { periodStart, periodEnd, financialYear };
}

async function loadRows(dir: string): Promise<{ rows: ReconcileCanonicalRow[]; skippedMonthCells: number }> {
  const rows: ReconcileCanonicalRow[] = [];
  let skippedMonthCells = 0;
  for (const file of WORKBOOKS) {
    const path = join(dir, file);
    if (!existsSync(path)) continue;
    const wb = await readWorkbook(readFileSync(path));
    for (const s of wb as WorkbookSheet[]) {
      const headerIndex = s.rows.findIndex((r, i) => i < 12 && r.some((c) => norm(c.text) === 'netsalary'));
      if (headerIndex < 0) continue;
      const cols = (s.rows[headerIndex] ?? []).map((c) => norm(c.text));
      const b = cols.indexOf('basicda');
      const e = cols.indexOf('ebasicda');
      if (b < 0 || e < 0) continue;
      const findAfter = (name: string, start = e + 9) => {
        const idx = cols.indexOf(name, start);
        return idx < 0 ? undefined : idx;
      };
      const ci = cols.findIndex((x) => x === 'empcode' || x === 'updateempcode');
      const si = cols.findIndex((x) => x === 'state');
      const lwfI = findAfter('lwf');
      const colIdx: Record<string, number | undefined> = {
        incentive: findAfter('incentive'),
        travel: findAfter('travelreim'),
        tge: findAfter('totalgrossearned'),
        pf: findAfter('emppf'),
        esic: findAfter('empesic'),
        pt: findAfter('pt'),
        lwf: lwfI,
        net: findAfter('netsalary'),
        month: findAfter('month'),
        otherDed: lwfI !== undefined ? findAfter('other', lwfI + 1) : undefined,
      };

      for (let r = headerIndex + 1; r < s.rows.length; r += 1) {
        const cells = s.rows[r] ?? [];
        const codeText = ci >= 0 ? (cells[ci]?.text ?? '').trim() : '';
        const netText = colIdx.net !== undefined ? (cells[colIdx.net]?.text ?? '').trim() : '';
        const grossText = (cells[b + 8]?.text ?? '').trim();
        if (!codeText && !netText && !grossText) continue;

        const per = periodOfMonthLabel(colIdx.month !== undefined ? (cells[colIdx.month]?.text ?? '') : '');
        if (!per) {
          skippedMonthCells += 1;
          continue;
        }
        const stateRaw = si >= 0 ? String(cells[si]?.text ?? '').trim().toLowerCase() : '';
        const stateCode = STATE_CODES[stateRaw] ?? 'MH';
        const fixedPaise: Record<string, string> = {};
        const earnedSheetPaise: Record<string, string> = {};
        OWNER_FIXED_SLOTS.forEach((slot, k) => {
          fixedPaise[slot.code] = paiseExact(cells[b + k]?.raw);
          earnedSheetPaise[slot.code] = paiseExact(cells[e + k]?.raw);
        });
        rows.push({
          file,
          sheet: s.name,
          excelRow: r + 1,
          hasEmployeeCode: codeText.length > 0,
          ...per,
          stateCode,
          mDays: countExact(cells[e - 2]?.raw),
          pDays: countExact(cells[e - 1]?.raw),
          fixedPaise,
          earnedSheetPaise,
          eGrossPaise: paiseExact(cells[e + 8]?.raw),
          incentivePaise: paiseExact(colIdx.incentive !== undefined ? cells[colIdx.incentive]?.raw : null),
          travelReimPaise: paiseExact(colIdx.travel !== undefined ? cells[colIdx.travel]?.raw : null),
          totalGrossEarnedPaise: paiseExact(colIdx.tge !== undefined ? cells[colIdx.tge]?.raw : null),
          empPfPaise: paiseExact(colIdx.pf !== undefined ? cells[colIdx.pf]?.raw : null),
          empEsicPaise: paiseExact(colIdx.esic !== undefined ? cells[colIdx.esic]?.raw : null),
          ptPaise: paiseExact(colIdx.pt !== undefined ? cells[colIdx.pt]?.raw : null),
          lwfPaise: paiseExact(colIdx.lwf !== undefined ? cells[colIdx.lwf]?.raw : null),
          otherDedPaise: paiseExact(colIdx.otherDed !== undefined ? cells[colIdx.otherDed]?.raw : null),
          netPaise: paiseExact(colIdx.net !== undefined ? cells[colIdx.net]?.raw : null),
        });
      }
    }
  }
  return { rows, skippedMonthCells };
}

const dir = process.env.REAL_DATA_DIR ?? join(process.env.USERPROFILE ?? '', 'Downloads');
const present = WORKBOOKS.filter((f) => existsSync(join(dir, f)));
if (present.length === 0) {
  console.log(JSON.stringify({ ran: false, reason: 'no payroll workbooks found in REAL_DATA_DIR' }));
  process.exit(0);
}

const { rows, skippedMonthCells } = await loadRows(dir);
const esiPack = VERIFIED_RULE_PACKS.find((p) => p.code === 'ESI');
const esiLimitPaise = esiPack ? BigInt(String((esiPack.payload as { wageLimitPaise: unknown }).wageLimitPaise)) : 2100000n;
const summary = runConventionReconciliation(rows, { rulePacks: VERIFIED_RULE_PACKS, esiLimitPaise });

// Wide attendance matrix check on UH Delhi (the client's own totals vs day letters).
let attendanceWideCheck: Record<string, unknown> = { ran: false };
const uhDelhiPath = join(dir, 'UH Delhi.xlsx');
if (existsSync(uhDelhiPath)) {
  const raw = await readXlsxFile(readFileSync(uhDelhiPath));
  const layout = detectWideAttendanceSheet(raw.map((s) => ({ name: s.sheet, rows: s.data })));
  if (layout) {
    const r = readWideAttendance(layout);
    attendanceWideCheck = {
      ran: true,
      rows: r.rows.length,
      summaryStatements: r.summaryStatements,
      summaryMismatches: r.summaryMismatches,
      errorsReported: r.errors.length,
      unreadableCells: r.unreadableCells,
    };
  }
}

const compact = (p: typeof summary.overlay) => ({
  rows: p.rows,
  rowsComputed: p.rowsComputed,
  refusedCount: p.refusedRows.length,
  refusedErrorKinds: [...new Set(p.refusedRows.map((r) => r.errorKind))],
  totalDifferences: p.totalDifferences,
  byClassification: p.byClassification,
  byMetric: p.byMetric,
  dataFlags: p.dataFlags,
  unexplainedCount: p.unexplainedRefs.length,
  unexplainedRefs: p.unexplainedRefs.slice(0, 30),
});

console.log(
  JSON.stringify(
    {
      ran: true,
      workbooksFound: present.length,
      skippedMonthCells,
      moneyHygiene,
      dataAnomalyCountsMeasured: {
        rowsWithoutCode: summary.overlay.dataFlags.rowsWithoutCode,
        pDaysAboveMDays: summary.overlay.dataFlags.pDaysAboveMDays,
        esicRowsDeviatingFromOwnerFormula:
          rows.length - summary.overlay.dataFlags.sheetEsicMatchesOwnerFormula,
        attendanceSummaryCountDisagreements:
          typeof attendanceWideCheck.summaryMismatches === 'number'
            ? attendanceWideCheck.summaryMismatches
            : null,
      },
      esiLimitPaise: esiLimitPaise.toString(),
      attendanceWideCheck,
      overlay: compact(summary.overlay),
      statutory: compact(summary.statutory),
    },
    null,
    2,
  ),
);
