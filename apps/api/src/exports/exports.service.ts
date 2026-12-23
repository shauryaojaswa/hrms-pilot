/**
 * Statutory exports.
 *
 * Loads one payroll run (statements, money lines and the frozen input snapshot)
 * inside the tenant transaction, normalises it into an `ExportRun`, and hands it
 * to the pure builders. The builders own the file formats; this service owns
 * the database shape.
 *
 * Wage bases that are not stored as their own line (EPF/EPS/EDLI/ESI wages,
 * the annual TDS projection) are recovered from the statutory line TRACES the
 * engine wrote, so the files reflect what the engine actually computed rather
 * than a re-derivation.
 */
import { BadRequestException, Inject, Injectable, NotFoundException, PayloadTooLargeException } from '@nestjs/common';
import { DatabaseService } from '../db/database.service.js';
import { loadConfig } from '../config.js';
import type { TenantContext } from '../tenancy/tenant-context.js';
import {
  buildEcrExport,
  buildEmployeeRegisterExport,
  buildEsiExport,
  buildEsiSpreadsheet,
  buildLwfExport,
  buildPtExport,
  buildTdsExport,
} from './export-builders.js';
import { financialYearOf } from './tds-form.js';
import type {
  ExportEmployee,
  ExportFile,
  ExportPfWageBases,
  ExportRun,
  ExportTdsProjection,
  ExportWorkbook,
} from './exports.types.js';
import { decryptIdentifier } from '../common/crypto.js';

type RunRow = {
  run_id: string;
  period_start: string;
  period_end: string;
};

type StatementRow = {
  employee_id: string;
  gross_paisa: string;
  deductions_paisa: string;
  net_paisa: string;
  employee_code: string;
  full_name: string;
  uan: string | null;
  esic_ip_number: string | null;
  pan: string | null;
  state_code: string | null;
};

type LineRow = {
  employee_id: string;
  component_code: string;
  amount_paisa: string;
  trace: unknown;
};

type SnapshotRow = {
  employee_id: string;
  payload: unknown;
};

export type ExportKind = 'ecr' | 'esi' | 'pt' | 'lwf' | '24q' | 'employee-register';

/** The exports that are a real FILE rather than a JSON answer. */
export type ExportFileKind = 'esi-xlsx';

/**
 * Statutory wage filings belong to ONE wage month (ECR, ESI, PT, LWF). A
 * period that straddles two months is REFUSED with a message naming both
 * months until a per-wage-month allocation exists (O7): a wrong ECR filed
 * under the wrong month is worse than no file. The quarterly TDS data feed
 * and the internal employee register are not monthly wage filings.
 */
export function assertSingleWageMonth(kind: string, run: Pick<ExportRun, 'period'>): void {
  if (kind !== 'ecr' && kind !== 'esi' && kind !== 'pt' && kind !== 'lwf') return;
  const { periodStart, periodEnd } = run.period;
  const startMonth = periodStart.slice(0, 7);
  const endMonth = periodEnd.slice(0, 7);
  if (startMonth === endMonth) return;
  throw new BadRequestException(
    `the ${kind.toUpperCase()} export is refused for period ${periodStart}..${periodEnd} because it straddles two wage months ` +
      `(${startMonth} and ${endMonth}): per-wage-month allocation is not built yet, and a wrong statutory file is worse than none`,
  );
}

const BUILDERS: Record<ExportKind, (run: ExportRun) => ExportFile> = {
  ecr: buildEcrExport,
  esi: buildEsiExport,
  pt: buildPtExport,
  lwf: buildLwfExport,
  '24q': buildTdsExport,
  'employee-register': buildEmployeeRegisterExport,
};

/**
 * What each export says about itself.
 *
 * The default is the truth every statutory file carries. The TDS statement
 * says more, because there is more to be honest about: the file it produces
 * is a DATA FEED, not the quarterly return, and the return for TY 2026-27 is
 * a fixed-width ASCII file that only FVU can turn into a .fvu.
 */
const VERIFICATION_NOTES: Partial<Record<ExportKind, string>> = {
  '24q':
    'This is a DATA FEED, not the quarterly TDS statement: the statutory Form 138 (TY 2026-27) ' +
    'is a fixed-width ASCII file with Annexure I (Q1-Q3) and Annexure I and II (Q4), validated by ' +
    'FVU into a .fvu file, and we do not produce that file. Do not file this file - use it for ' +
    'shadow calculation and reconciliation until it has been FVU-validated.',
};

const FILE_BUILDERS: Record<ExportFileKind, (run: ExportRun) => Promise<ExportWorkbook>> = {
  'esi-xlsx': buildEsiSpreadsheet,
};

function asRecord(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function readPaise(value: unknown): bigint | null {
  if (typeof value === 'bigint') return value;
  if (typeof value === 'string' && /^\d+$/.test(value)) return BigInt(value);
  return null;
}

function traceInputs(trace: unknown): Record<string, unknown> {
  return asRecord(asRecord(trace)?.['inputs']) ?? {};
}

function traceChildren(trace: unknown): unknown[] {
  const children = asRecord(trace)?.['children'];
  return Array.isArray(children) ? children : [];
}

function sumTraceSegments(trace: unknown, key: string): bigint | null {
  let total = 0n;
  let found = false;
  for (const child of traceChildren(trace)) {
    const value = readPaise(traceInputs(child)[key]);
    if (value !== null) {
      total += value;
      found = true;
    }
  }
  return found ? total : null;
}

function maxTraceSegments(trace: unknown, key: string): bigint | null {
  let max: bigint | null = null;
  for (const child of traceChildren(trace)) {
    const value = readPaise(traceInputs(child)[key]);
    if (value !== null && (max === null || value > max)) max = value;
  }
  return max;
}

/** PF wage bases from the PF employee line trace (per-segment inputs). */
function pfWageBases(trace: unknown): ExportPfWageBases | null {
  const wages = sumTraceSegments(trace, 'wagesPaise');
  const contribution = sumTraceSegments(trace, 'contributionWagePaise');
  if (wages === null || contribution === null) return null;
  const ceiling = maxTraceSegments(trace, 'wageCeilingPaise');
  return {
    wagesPaise: wages.toString(),
    contributionWagePaise: contribution.toString(),
    ceilingPaise: (ceiling ?? wages).toString(),
  };
}

/** Annual TDS projection from the TDS line trace and its annual child. */
function tdsProjection(trace: unknown): ExportTdsProjection | null {
  const inputs = traceInputs(trace);
  const taxableIncome = readPaise(inputs['taxableIncomePaise']);
  const children = traceChildren(trace);
  const annualInputs = children.length > 0 ? traceInputs(children[0]) : {};
  const cess = readPaise(annualInputs['cessPaise']);
  if (taxableIncome === null || cess === null) return null;

  const slabTax = readPaise(annualInputs['slabTaxPaise']) ?? 0n;
  const rebate = readPaise(annualInputs['rebatePaise']) ?? 0n;
  const marginalRelief = readPaise(annualInputs['marginalReliefPaise']) ?? 0n;
  const surcharge = readPaise(annualInputs['surchargePaise']) ?? 0n;
  const surchargeRelief = readPaise(annualInputs['surchargeReliefPaise']) ?? 0n;
  const tax = slabTax - rebate - marginalRelief + surcharge - surchargeRelief;

  return {
    taxableIncomePaise: taxableIncome.toString(),
    taxPaise: (tax > 0n ? tax : 0n).toString(),
    cessPaise: cess.toString(),
  };
}

interface DayCounts {
  paidDays: number;
  ncpDays: number;
}

/**
 * Paid and non-contributory days from the frozen attendance summary.
 * Half days are carried in half-day units and rounded HALF-UP to whole days.
 */
function paidAndNcpDays(payload: unknown): DayCounts {
  const attendance = asRecord(asRecord(payload)?.['attendance']);
  const count = (key: string): number => {
    const value = attendance?.[key];
    return typeof value === 'number' && Number.isFinite(value) && value > 0 ? Math.trunc(value) : 0;
  };
  const paidHalfDays =
    2 *
      (count('presentDays') +
        count('paidLeaveDays') +
        count('weeklyOffDays') +
        count('holidayDays') +
        count('onDutyDays')) +
    count('halfDays');
  const ncpHalfDays = 2 * (count('absentDays') + count('lopLeaveDays')) + count('halfDays');
  return {
    paidDays: Math.floor((paidHalfDays + 1) / 2),
    ncpDays: Math.floor((ncpHalfDays + 1) / 2),
  };
}

/** 'YYYY-MM-DD' → Indian financial year 'YYYY-YY' (April–March). */
export { financialYearOf } from './tds-form.js';

@Injectable()
export class ExportsService {
  /** The most employees one in-process export may carry. */
  private readonly maxExportEmployees: number;

  // Explicit @Inject: esbuild emits no design:paramtypes metadata.
  constructor(@Inject(DatabaseService) private readonly db: DatabaseService) {
    this.maxExportEmployees = loadConfig().maxExportEmployees;
  }

  async build(context: TenantContext, kind: ExportKind, runId: string): Promise<ExportFile> {
    const run = await this.loadRun(context, runId);
    assertSingleWageMonth(kind, run);
    const file = BUILDERS[kind](run);
    // Every statutory file says, in the response, that its layout has not been
    // validated against the portal. A file that looks official but has never
    // been checked is the most dangerous thing this product can hand a user.
    return {
      ...file,
      verification: {
        status: 'UNVERIFIED',
        note:
          VERIFICATION_NOTES[kind] ??
          'This layout has not been validated against the portal or the bank. ' +
            'Check it with the portal before you file it.',
      },
    };
  }

  /**
   * An export that is a real FILE - bytes, not text.
   *
   * The ESI file the portal is said to want is a spreadsheet, so it is one:
   * a workbook with the money in numeric cells, the same rows as the CSV.
   */
  async buildFile(
    context: TenantContext,
    kind: ExportFileKind,
    runId: string,
  ): Promise<ExportWorkbook> {
    const run = await this.loadRun(context, runId);
    assertSingleWageMonth(kind, run);
    const file = await FILE_BUILDERS[kind](run);
    return {
      ...file,
      verification: {
        status: 'UNVERIFIED',
        note:
          'This layout has not been validated against the portal or the bank. ' +
          'Check it with the portal before you file it.',
      },
    };
  }

  private async loadRun(context: TenantContext, runId: string): Promise<ExportRun> {
    return this.db.withTenant(context.tenantId, async (client) => {
      const run = await client.query<RunRow>(
        `SELECT r.id AS run_id,
                p.start_date::text AS period_start,
                p.end_date::text AS period_end
           FROM payroll_runs r
           JOIN payroll_periods p ON p.tenant_id = r.tenant_id AND p.id = r.period_id
          WHERE r.tenant_id = $1 AND r.id = $2`,
        [context.tenantId, runId],
      );
      const runRow = run.rows[0];
      if (!runRow) throw new NotFoundException('payroll run not found');

      // The export is built IN the API task: the statements, the money lines
      // with their traces, and the frozen snapshot all go into memory, and
      // the file itself is a second copy. Measured on a 200-employee run:
      // 818,692 bytes of trace and 281,400 bytes of snapshot - about 5.8 KB
      // per employee in the database, and roughly 30 KB per employee parsed.
      // So the cap is what keeps the task alive: 2,000 employees is ~60 MB,
      // inside the 1,024 MiB task with room for the pool and the other
      // requests. Above the cap the answer is not a bigger heap - it is the
      // worker, which streams the file to disk (ADR-011).
      const headcount = await client.query<{ c: number }>(
        `SELECT count(*)::int AS c FROM payroll_statements WHERE tenant_id = $1 AND run_id = $2`,
        [context.tenantId, runId],
      );
      const employeeCount = headcount.rows[0]?.c ?? 0;
      if (employeeCount > this.maxExportEmployees) {
        throw new PayloadTooLargeException(
          `this run has ${employeeCount} employees and the in-process export is bounded at ` +
            `${this.maxExportEmployees}. A file this size is generated by the worker, which ` +
            `streams it to disk; ask support to produce it.`,
        );
      }

      const statements = await client.query<StatementRow>(
        `SELECT s.employee_id,
                s.gross_paisa::text AS gross_paisa,
                s.deductions_paisa::text AS deductions_paisa,
                s.net_paisa::text AS net_paisa,
                e.employee_code,
                e.full_name,
                e.uan,
                e.esic_ip_number,
                e.pan,
                w.state_code
           FROM payroll_statements s
           JOIN employees e ON e.tenant_id = s.tenant_id AND e.id = s.employee_id
           LEFT JOIN work_locations w ON w.tenant_id = e.tenant_id AND w.id = e.location_id
          WHERE s.tenant_id = $1 AND s.run_id = $2`,
        [context.tenantId, runId],
      );

      const lines = await client.query<LineRow>(
        `SELECT employee_id, component_code, amount_paisa::text AS amount_paisa, trace
           FROM payroll_lines
          WHERE tenant_id = $1 AND run_id = $2
          ORDER BY employee_id, seq`,
        [context.tenantId, runId],
      );

      const snapshots = await client.query<SnapshotRow>(
        `SELECT DISTINCT ON (employee_id) employee_id, payload
           FROM payroll_inputs_snapshot
          WHERE tenant_id = $1 AND run_id = $2
          ORDER BY employee_id, input_rev DESC`,
        [context.tenantId, runId],
      );

      const linesByEmployee = new Map<string, LineRow[]>();
      for (const line of lines.rows) {
        const list = linesByEmployee.get(line.employee_id) ?? [];
        list.push(line);
        linesByEmployee.set(line.employee_id, list);
      }
      const snapshotByEmployee = new Map<string, unknown>();
      for (const snapshot of snapshots.rows) {
        snapshotByEmployee.set(snapshot.employee_id, snapshot.payload);
      }

      const employees = statements.rows.map((statement) =>
        this.normalize(
          statement,
          linesByEmployee.get(statement.employee_id) ?? [],
          snapshotByEmployee.get(statement.employee_id),
        ),
      );

      return {
        runId: runRow.run_id,
        period: {
          periodStart: runRow.period_start,
          periodEnd: runRow.period_end,
          financialYear: financialYearOf(runRow.period_start),
        },
        employees,
      };
    });
  }

  private normalize(
    statement: StatementRow,
    lines: readonly LineRow[],
    snapshotPayload: unknown,
  ): ExportEmployee {
    const byCode = new Map<string, LineRow>();
    for (const line of lines) byCode.set(line.component_code, line);

    const pfTrace = byCode.get('PF_EMPLOYEE')?.trace ?? null;
    const esiTrace = byCode.get('ESI_EMPLOYEE')?.trace ?? null;
    const tdsTrace = byCode.get('TDS')?.trace ?? null;
    const esiWages = esiTrace === null ? null : sumTraceSegments(esiTrace, 'wagesPaise');
    const days = paidAndNcpDays(snapshotPayload);

    return {
      employeeCode: statement.employee_code,
      fullName: statement.full_name,
      // Identifiers are encrypted at rest; decrypt so the export file carries
      // the real values (the same values the UI sees).
      uan: decryptIdentifier(statement.uan),
      esicIpNumber: decryptIdentifier(statement.esic_ip_number),
      pan: decryptIdentifier(statement.pan),
      stateCode: statement.state_code ?? '',
      paidDays: days.paidDays,
      ncpDays: days.ncpDays,
      grossPaise: String(statement.gross_paisa),
      deductionsPaise: String(statement.deductions_paisa),
      netPaise: String(statement.net_paisa),
      lines: lines.map((line) => ({
        code: line.component_code,
        amountPaise: String(line.amount_paisa),
      })),
      pf: pfTrace === null ? null : pfWageBases(pfTrace),
      esiWagesPaise: esiWages === null ? null : esiWages.toString(),
      tds: tdsTrace === null ? null : tdsProjection(tdsTrace),
    };
  }
}
