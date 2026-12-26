/**
 * O5: PER-EMPLOYEE SALARY IMPORT FROM THE OWNER'S REGISTER COLUMNS.
 *
 * The owner's payroll register is one wide sheet per month: an employee code,
 * a name, and a column for every fixed component ("Basic + DA", HRA, Mobile,
 * TA, Washing Allowance, Statutory_ Bonus, Stipend...). This lane reads the
 * fixed-component columns of that sheet and turns them into ONE effective-
 * dated salary version per employee.
 *
 * SAME MACHINERY AS THE ONBOARDING WORKBOOK (§11)
 *
 *   PREVIEW  reads the workbook once, decides an outcome per row, and stages
 *            it in `employee_import_batches` / `employee_import_rows` with
 *            source 'SALARY_REGISTER'. It writes NO salary version.
 *   COMMIT   writes one salary version per CREATE/UPDATE row, through
 *            EmployeesService.createSalaryVersion - the same service the
 *            manual form uses - one row at a time, each in its own call, so a
 *            row that fails cannot roll back the rows around it.
 *
 * The two rules that shape everything here:
 *
 *   - MONEY IS NEVER A FLOAT. A cell is read with `parseMoneyCell` (BigInt
 *     string arithmetic), so 15000.50 is 1500050 paise and never 1500051.
 *     A blank cell is OMITTED from the version - never written as 0 - and a
 *     non-blank invalid or negative one refuses the ROW, not the file.
 *   - RE-IMPORT CHANGES NOTHING. A row whose latest version already carries
 *     the same monthly amounts on the same effective date is UNCHANGED, and
 *     the commit writes nothing for it. The brief's acceptance criterion is
 *     exactly this: no second salary version on re-import.
 *
 * The workbook itself is never stored - only its sha256. No identifier
 * (Aadhaar, PAN, bank number) is read or written by this lane at all: the only
 * per-row payload is the component paise amounts.
 */
import {
  BadRequestException,
  HttpException,
  Inject,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { createHash } from 'node:crypto';
import { isInstructionRow, isRepeatedHeaderRow, normalizeHeader, parseMoneyCell, parseSpreadsheetDate, readWorkbook } from '@hrms/importers';
import type { WorkbookCell, WorkbookSheet } from '@hrms/importers';
import type { ComponentDef, ExemptionKind, WageCharacter } from '@hrms/payroll-engine';
import type pg from 'pg';
import { writeAuditLog } from '../audit/audit-log.js';
import { isDateString, ValidationError } from '../common/validation.js';
import { DatabaseService } from '../db/database.service.js';
import { EmployeesService } from '../employees/employees.service.js';
import { loadTenantPolicyForDate } from '../payroll/payroll-policy.js';
import type { TenantContext } from '../tenancy/tenant-context.js';
import { checkFixedInhand, type FixedInhandCheckResult } from './fixed-inhand.js';

/** The largest workbook the preview will read, in bytes (same bound as §11). */
const MAX_WORKBOOK_BYTES = 20 * 1024 * 1024;

/** A batch holds at most this many rows in a response; the batch is unbounded. */
const ROW_PAGE_LIMIT = 2000;

/** This lane's own `employee_import_batches.source`: it never mixes with §11. */
const SOURCE = 'SALARY_REGISTER';

/** The first rows of a sheet a header may hide in. */
const HEADER_SCAN_ROWS = 10;

type Outcome = 'CREATE' | 'UPDATE' | 'UNCHANGED' | 'NEEDS_DECISION' | 'REJECT';

/**
 * ONE column of the owner's salary mapping.
 *
 * The canonical mapping is fixed on purpose: these are the owner's own
 * component names, and every payroll file they send spells them the same way
 * (with the known exceptions below). `aliases` are NORMALISED headers - the
 * form `normalizeHeader` produces - and the first matching column wins.
 */
interface SalaryColumn {
  /** The component code stored in the salary version. */
  code: string;
  /** The component's display name. */
  name: string;
  /** The legal character of the payment (drives PF/ESI/bonus/gratuity). */
  character: WageCharacter;
  /** The tax exemption character. */
  exemptUnder: ExemptionKind;
  /** Normalised header spellings this column is known by. */
  aliases: readonly string[];
}

/**
 * THE OWNER'S FIXED SALARY MAPPING.
 *
 * Order is the order components are written in a version. The first alias in
 * a sheet's header (left to right) wins per code, so a sheet carrying both
 * "Basic" and "Basic + DA" maps the one that comes first.
 */
const SALARY_COLUMNS: readonly SalaryColumn[] = [
  {
    code: 'BASIC',
    name: 'Basic + DA',
    character: 'BASIC',
    exemptUnder: 'NONE',
    aliases: ['basic da', 'basic'],
  },
  {
    code: 'HRA',
    name: 'House Rent Allowance',
    character: 'HRA',
    exemptUnder: 'HRA',
    aliases: ['hra'],
  },
  {
    // The catalogue's own code for the "Mobile" column is SPECIAL_ALLOWANCE:
    // the register's Mobile cell is an ordinary allowance, and the existing
    // structures already carry SPECIAL_ALLOWANCE.
    code: 'SPECIAL_ALLOWANCE',
    name: 'Mobile',
    character: 'SPECIAL_ALLOWANCE',
    exemptUnder: 'NONE',
    aliases: ['mobile'],
  },
  {
    code: 'CONVEYANCE',
    name: 'TA',
    character: 'CONVEYANCE',
    exemptUnder: 'NONE',
    aliases: ['ta'],
  },
  {
    code: 'WASHING_ALLOWANCE',
    name: 'Washing Allowance',
    character: 'SPECIAL_EXPENSE',
    exemptUnder: 'NONE',
    aliases: ['washing allowance'],
  },
  {
    code: 'STATUTORY_BONUS',
    name: 'Statutory_ Bonus',
    character: 'STATUTORY_BONUS',
    exemptUnder: 'NONE',
    aliases: ['statutory bonus'],
  },
  {
    // The owner's payroll files spell it "Stiphend".
    code: 'STIPEND',
    name: 'Stipend',
    character: 'SPECIAL_ALLOWANCE',
    exemptUnder: 'NONE',
    aliases: ['stipend', 'stiphend'],
  },
];

/** The columns that name the employee - tried in this order. */
const CODE_HEADERS: readonly string[] = [
  'emp code',
  'update emp code',
  'employee code',
  'empcode',
  'employee id',
  'code',
];
/** A serial column, only when no real code column exists. */
const CODE_FALLBACK_HEADERS: readonly string[] = ['s n', 'sno', 's no', 'sl no', 'sr no', 'serial no'];
/** The optional per-row effective date. */
const EFFECTIVE_DATE_HEADERS: readonly string[] = ['salary effective from', 'effective from'];

/** One mapped column of the chosen sheet. */
interface MappedColumn {
  column: number;
  header: string;
  mapping: SalaryColumn;
}

/** Where the salary table starts and what each column means. */
interface HeaderLayout {
  headerIndex: number;
  codeColumn: number;
  effectiveDateColumn: number | null;
  /** The effective-date column's header, for an issue that names it. */
  effectiveDateHeader: string | null;
  /** `Fixed Inhand` is a CHECK, never a component: its column index, or null. */
  fixedInhandColumn: number | null;
  columns: MappedColumn[];
}

/** The latest salary version an employee already has, as compared at preview. */
interface ExistingVersion {
  employeeId: string;
  id: string;
  structureId: string | null;
  validFrom: string;
  validTo: string | null;
  monthly: Record<string, string>;
}

/** A staged row: what the preview decided, and the payload a commit writes. */
interface StagedRow {
  sheetName: string;
  sheetRow: number;
  outcome: Outcome;
  reason: string | null;
  employeeCode: string | null;
  fullName: string | null;
  employeeId: string | null;
  data: Record<string, unknown>;
}

/** A row-level note for the operator. It NEVER quotes a cell's value. */
interface SalaryIssue {
  sheet: string;
  row: number;
  column: string | null;
  code: string;
  message: string;
}

/** What the operator asked for, from the query (or the JSON body fallback). */
interface SalaryMappings {
  validFrom?: string;
  sheet?: string;
}

@Injectable()
export class SalaryImportsService {
  constructor(
    @Inject(DatabaseService) private readonly db: DatabaseService,
    @Inject(EmployeesService) private readonly employees: EmployeesService,
  ) {}

  // ------------------------------------------------------------------
  // preview
  // ------------------------------------------------------------------

  /**
   * Read the workbook and stage one row per employee.
   *
   * Nothing is written but the batch and its rows: no salary version exists
   * until a commit. The effective date is REQUIRED - `validFrom` is never
   * invented - because a salary version dated to "today" for a past payroll
   * month is a wrong salary that looks right.
   */
  async preview(
    context: TenantContext,
    workbook: Buffer,
    options: { fileName?: string; mappings?: unknown },
  ): Promise<unknown> {
    if (!Buffer.isBuffer(workbook) || workbook.length === 0) {
      throw new BadRequestException('the workbook body is required');
    }
    if (workbook.length > MAX_WORKBOOK_BYTES) {
      throw new BadRequestException('the workbook is larger than 20 MB');
    }
    const mappings = readMappings(options.mappings);
    if (!mappings.validFrom) {
      throw new BadRequestException(
        'validFrom is required (YYYY-MM-DD): the effective date of a salary version is never invented',
      );
    }
    if (!isDateString(mappings.validFrom)) {
      throw new BadRequestException('validFrom must be a YYYY-MM-DD date');
    }

    let sheets: WorkbookSheet[];
    try {
      sheets = await readWorkbook(workbook);
    } catch (error) {
      throw new BadRequestException(
        `the workbook could not be read: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
    const { sheet, layout } = selectSheet(sheets, mappings.sheet);
    const fileSha256 = createHash('sha256').update(workbook).digest('hex');
    const dataRows = sheet.rows.slice(layout.headerIndex + 1);
    if (dataRows.length === 0) {
      throw new BadRequestException('the sheet has a salary header but no rows under it');
    }

    return this.db.withTenant(context.tenantId, async (client) => {
      // This company's employees, by code. RLS already narrows the read to
      // the tenant; the code is the ONLY identity this lane trusts - it never
      // guesses an employee from a name.
      const employees = await client.query<{
        id: string;
        employee_code: string;
        full_name: string;
        gender: string | null;
        date_of_birth: string | null;
        statutory_flags: Record<string, unknown> | null;
        state_code: string | null;
      }>(
        `SELECT e.id, e.employee_code, e.full_name, e.gender, e.date_of_birth::text AS date_of_birth,
                e.statutory_flags, l.state_code
           FROM employees e
           LEFT JOIN work_locations l ON l.tenant_id = e.tenant_id AND l.id = e.location_id
          WHERE e.tenant_id = $1`,
        [context.tenantId],
      );
      const employeeByCode = new Map(employees.rows.map((row) => [row.employee_code, row]));
      const policy = await loadTenantPolicyForDate(client, context.tenantId, mappings.validFrom!);

      // Template instruction/footer rows ("Value", "Y/N", "*Create Componant")
      // and repeated header rows are NOT salary rows — skip them with a warning
      // instead of staging bogus REJECT rows (CODE_MISSING / EMPLOYEE_NOT_FOUND),
      // while keeping exact 1-based sheet row numbers on real salary rows.
      const issues: SalaryIssue[] = [];
      const headerRawCells = (sheet.rows[layout.headerIndex] ?? []).map((cell) => cell.raw);
      const nonInstructionRows: Array<{ cells: WorkbookCell[]; rowNumber: number }> = [];
      for (let offset = 0; offset < dataRows.length; offset += 1) {
        const cells = dataRows[offset] ?? [];
        const rowNumber = layout.headerIndex + 2 + offset;
        if (cells.every((cell) => cell.text === '')) continue;
        if (isRepeatedHeaderRow(cells.map((cell) => cell.raw), headerRawCells)) {
          issues.push({
            sheet: sheet.name,
            row: rowNumber,
            column: null,
            code: 'REPEATED_HEADER_ROW',
            message: 'Repeated header row skipped — it is not a salary row.',
          });
          continue;
        }
        if (isInstructionRow(cells.map((cell) => cell.text))) {
          issues.push({
            sheet: sheet.name,
            row: rowNumber,
            column: null,
            code: 'ROW_SKIPPED_INSTRUCTION',
            message: 'Template instruction or footer row skipped — it is not a salary row.',
          });
          continue;
        }
        nonInstructionRows.push({ cells, rowNumber });
      }

      // A code that appears twice in the real salary rows is a decision for a person:
      // both rows are kept and both are reported, never "the last one wins".
      const codeCounts = new Map<string, number>();
      for (const { cells } of nonInstructionRows) {
        const code = cellText(cells[layout.codeColumn]).trim();
        if (code) codeCounts.set(code, (codeCounts.get(code) ?? 0) + 1);
      }
      const duplicateCodes = new Set(
        [...codeCounts.entries()].filter(([, count]) => count > 1).map(([code]) => code),
      );

      const matchedEmployeeIds = [
        ...new Set(
          nonInstructionRows
            .map(({ cells }) => employeeByCode.get(cellText(cells[layout.codeColumn]).trim())?.id)
            .filter((id): id is string => typeof id === 'string'),
        ),
      ];
      const latestVersions = await this.latestVersions(client, context.tenantId, matchedEmployeeIds);

      const staged: StagedRow[] = [];
      nonInstructionRows.forEach(({ cells, rowNumber }) => {
        const result = stageRow({
          sheetName: sheet.name,
          rowNumber,
          cells,
          layout,
          employeeByCode,
          latestVersions,
          duplicateCodes,
          defaultValidFrom: mappings.validFrom!,
        });
        issues.push(...result.issues);
        if (result.row) {
          // `Fixed Inhand` check (O5): compared and reported, NEVER stored
          // inside `components.monthly` and never changing an amount.
          const fiCol = layout.fixedInhandColumn;
          if (fiCol !== null && result.row.outcome !== 'REJECT') {
            const parsedFi = parseMoneyCell(cells[fiCol]?.raw ?? null);
            if (parsedFi.status !== 'EMPTY') {
              const fiMeta = result.row.employeeCode
                ? employeeByCode.get(result.row.employeeCode)
                : undefined;
              const monthlyForCheck =
                (result.row.data.components as { monthly?: Record<string, string> } | undefined)?.monthly ?? {};
              const defs = (result.row.data.components as { components?: ComponentDef[] } | undefined)?.components ?? [];
              let check: FixedInhandCheckResult | null = null;
              if (parsedFi.status === 'INVALID' || parsedFi.paise === null) {
                check = {
                  status: 'UNVERIFIED',
                  statedPaise: '0',
                  computedNetPaise: null,
                  differencePaise: null,
                  tolerancePaise: '100',
                  note: 'the Fixed Inhand cell is not a readable rupee amount',
                };
              } else {
                check = checkFixedInhand({
                  statedPaise: parsedFi.paise,
                  monthly: monthlyForCheck,
                  components: defs,
                  policy,
                  statutory: {
                    flags: fiMeta?.statutory_flags ?? null,
                    gender: fiMeta?.gender ?? null,
                    dateOfBirth: fiMeta?.date_of_birth ?? null,
                    stateCode: fiMeta?.state_code ?? null,
                  },
                  validFrom: String(result.row.data.validFrom ?? mappings.validFrom),
                });
              }
              result.row.data.fixedInhand = check;
              if (check.status === 'DIFFERS') {
                issues.push({
                  sheet: sheet.name,
                  row: rowNumber,
                  column: 'Fixed Inhand',
                  code: 'FIXED_INHAND_DIFFERS',
                  message:
                    'The sheet\u2019s Fixed Inhand figure differs from the computed full-payable-days net beyond the ₹1 rounding tolerance. It is a check only and was never added as a component; open the row\u2019s fixedInhand field to compare.',
                });
              }
            }
          }
          staged.push(result.row);
        }
      });

      const fixedInhandSummary = { present: layout.fixedInhandColumn !== null, matched: 0, differed: 0, unverified: 0 };
      for (const r of staged) {
        const fi = r.data.fixedInhand as FixedInhandCheckResult | undefined;
        if (!fi) continue;
        if (fi.status === 'MATCH') fixedInhandSummary.matched += 1;
        else if (fi.status === 'DIFFERS') fixedInhandSummary.differed += 1;
        else fixedInhandSummary.unverified += 1;
      }

      const counts = countsOf(staged);
      const created = await client.query<{ id: string }>(
        `INSERT INTO employee_import_batches
           (tenant_id, source, file_name, file_sha256, mappings, sheet_summary, issues, summary, created_by)
         VALUES ($1, $2, $3, $4, $5::jsonb, $6::jsonb, $7::jsonb, $8::jsonb, $9)
         RETURNING id`,
        [
          context.tenantId,
          SOURCE,
          options.fileName ?? null,
          fileSha256,
          JSON.stringify({
            validFrom: mappings.validFrom,
            sheet: sheet.name,
            headerRow: layout.headerIndex + 1,
            effectiveDateColumn: layout.effectiveDateHeader,
            columns: layout.columns.map((column) => ({ header: column.header, code: column.mapping.code })),
          }),
          JSON.stringify([
            {
              name: sheet.name,
              headerRow: layout.headerIndex + 1,
              rows: dataRows.length,
              mappedColumns: layout.columns.length,
              fixedInhand: fixedInhandSummary,
            },
          ]),
          JSON.stringify(issues),
          JSON.stringify(counts),
          context.userId,
        ],
      );
      const importId = created.rows[0]!.id;

      for (const row of staged) {
        await client.query(
          `INSERT INTO employee_import_rows
             (tenant_id, batch_id, sheet_name, sheet_row, outcome, reason, employee_code, full_name, data, employee_id)
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9::jsonb, $10)`,
          [
            context.tenantId,
            importId,
            row.sheetName,
            row.sheetRow,
            row.outcome,
            row.reason,
            row.employeeCode,
            row.fullName,
            JSON.stringify(row.data),
            row.employeeId,
          ],
        );
      }

      await writeAuditLog(client, {
        tenantId: context.tenantId,
        actorId: context.userId,
        action: 'salary_import.previewed',
        entity: 'salary_import',
        entityId: importId,
        after: {
          fileSha256,
          sheet: sheet.name,
          validFrom: mappings.validFrom,
          rows: staged.length,
          counts,
        },
      });

      return {
        importId,
        status: 'PREVIEWED',
        sheet: { name: sheet.name, headerRow: layout.headerIndex + 1 },
        validFrom: mappings.validFrom,
        counts,
        fixedInhand: fixedInhandSummary,
        issues: issues.slice(0, ROW_PAGE_LIMIT),
        rows: staged.slice(0, ROW_PAGE_LIMIT).map(responseRow),
      };
    });
  }

  /** The latest salary version of each matched employee, for the comparison. */
  private async latestVersions(
    client: pg.PoolClient,
    tenantId: string,
    employeeIds: string[],
  ): Promise<Map<string, ExistingVersion>> {
    const out = new Map<string, ExistingVersion>();
    if (employeeIds.length === 0) return out;
    const rows = await client.query<{
      employee_id: string;
      id: string;
      structure_id: string;
      valid_from: string;
      valid_to: string | null;
      components: { monthly?: Record<string, unknown> } | null;
    }>(
      `SELECT DISTINCT ON (employee_id)
              employee_id, id, structure_id,
              valid_from::text AS valid_from, valid_to::text AS valid_to, components
         FROM employee_salary_versions
        WHERE tenant_id = $1 AND employee_id = ANY($2::uuid[])
        ORDER BY employee_id, valid_from DESC`,
      [tenantId, employeeIds],
    );
    for (const row of rows.rows) {
      const monthly: Record<string, string> = {};
      for (const [code, amount] of Object.entries(row.components?.monthly ?? {})) {
        monthly[code] = String(amount);
      }
      out.set(row.employee_id, {
        employeeId: row.employee_id,
        id: row.id,
        structureId: row.structure_id ?? null,
        validFrom: String(row.valid_from),
        validTo: row.valid_to === null ? null : String(row.valid_to),
        monthly,
      });
    }
    return out;
  }

  // ------------------------------------------------------------------
  // read
  // ------------------------------------------------------------------

  /**
   * One batch and its rows.
   *
   * The `source` filter matters: the staging tables are shared with the
   * onboarding workbook, and a salary-import id must never read an employee-
   * import batch (or the other way round).
   */
  async get(context: TenantContext, importId: string): Promise<unknown> {
    requireUuid(importId, 'import id');
    return this.db.withTenant(context.tenantId, async (client) => {
      const batch = await client.query(
        `SELECT id, status, source, file_name, file_sha256, mappings, sheet_summary, issues, summary,
                created_by, created_at, committed_at, committed_by
           FROM employee_import_batches
          WHERE tenant_id = $1 AND id = $2 AND source = $3`,
        [context.tenantId, importId, SOURCE],
      );
      if (batch.rows.length === 0) throw new NotFoundException('import not found');
      const rows = await client.query(
        `SELECT sheet_name, sheet_row, outcome, reason, employee_code, full_name, employee_id, data
           FROM employee_import_rows
          WHERE tenant_id = $1 AND batch_id = $2
          ORDER BY sheet_name, sheet_row
          LIMIT $3`,
        [context.tenantId, importId, ROW_PAGE_LIMIT],
      );
      return { ...shapeBatch(batch.rows[0]), rows: rows.rows.map(responseRowDb) };
    });
  }

  // ------------------------------------------------------------------
  // commit
  // ------------------------------------------------------------------

  /**
   * Write one salary version per CREATE/UPDATE row.
   *
   * `EmployeesService.createSalaryVersion` opens its own tenant transaction
   * (`withTenant` is not re-entrant), so it is called OUTSIDE any transaction
   * of ours - one call per row, each in its own try/catch. A row that fails is
   * recorded as REJECT with a machine reason; the rows after it still commit.
   *
   * Idempotency is twofold:
   *   - by the batch's own state: a COMMITTED batch answers with its summary
   *     and writes nothing;
   *   - by the salary version itself: a second write for the same effective
   *     date is refused by createSalaryVersion, so even a crash between the
   *     versions and the batch update cannot produce a second version.
   */
  async commit(context: TenantContext, importId: string): Promise<unknown> {
    requireUuid(importId, 'import id');
    const loaded = await this.db.withTenant(context.tenantId, async (client) => {
      const batch = await client.query(
        `SELECT id, status, summary
           FROM employee_import_batches
          WHERE tenant_id = $1 AND id = $2 AND source = $3
          FOR UPDATE`,
        [context.tenantId, importId, SOURCE],
      );
      if (batch.rows.length === 0) throw new NotFoundException('import not found');
      if (batch.rows[0]!.status === 'COMMITTED') {
        return { alreadyCommitted: true, summary: batch.rows[0]!.summary as Record<string, unknown> };
      }
      const rows = await client.query<{
        sheet_name: string;
        sheet_row: number;
        outcome: Outcome;
        employee_id: string | null;
        data: any;
      }>(
        `SELECT sheet_name, sheet_row, outcome, employee_id, data
           FROM employee_import_rows
          WHERE tenant_id = $1 AND batch_id = $2
          ORDER BY sheet_name, sheet_row`,
        [context.tenantId, importId],
      );
      return {
        alreadyCommitted: false,
        summary: (batch.rows[0]!.summary ?? {}) as Record<string, unknown>,
        rows: rows.rows,
      };
    });
    if (loaded.alreadyCommitted) {
      return { importId, status: 'COMMITTED', alreadyCommitted: true, ...(loaded.summary ?? {}) };
    }

    const committed = {
      created: 0,
      updated: 0,
      unchanged: 0,
      needsDecision: 0,
      rejected: 0,
      failed: 0,
    };
    const versions: Array<{ employeeId: string; salaryVersionId: string; sheet: string; row: number }> = [];
    const failures: Array<{ sheet: string; row: number; reason: string }> = [];
    const rowUpdates: Array<{
      sheet: string;
      row: number;
      ok: boolean;
      salaryVersionId?: string;
      reason?: string;
    }> = [];

    for (const row of loaded.rows ?? []) {
      if (row.outcome === 'UNCHANGED') {
        committed.unchanged += 1;
        continue;
      }
      if (row.outcome === 'NEEDS_DECISION') {
        committed.needsDecision += 1;
        continue;
      }
      if (row.outcome === 'REJECT') {
        committed.rejected += 1;
        continue;
      }
      try {
        if (!row.employee_id) throw new ValidationError('the row names no employee');
        const version = await this.employees.createSalaryVersion(
          context.tenantId,
          row.employee_id,
          salaryVersionBody(row.data),
          context.userId,
        );
        if (row.outcome === 'CREATE') committed.created += 1;
        else committed.updated += 1;
        versions.push({
          employeeId: row.employee_id,
          salaryVersionId: version.id,
          sheet: row.sheet_name,
          row: row.sheet_row,
        });
        rowUpdates.push({ sheet: row.sheet_name, row: row.sheet_row, ok: true, salaryVersionId: version.id });
      } catch (error) {
        committed.failed += 1;
        const reason = failureReason(error);
        failures.push({ sheet: row.sheet_name, row: row.sheet_row, reason });
        rowUpdates.push({ sheet: row.sheet_name, row: row.sheet_row, ok: false, reason });
      }
    }

    const summary = { ...(loaded.summary ?? {}), committed, versions, failures };
    const finalized = await this.db.withTenant(context.tenantId, async (client) => {
      for (const update of rowUpdates) {
        if (update.ok) {
          await client.query(
            `UPDATE employee_import_rows SET data = data || $4::jsonb
              WHERE tenant_id = $1 AND batch_id = $2 AND sheet_name = $3 AND sheet_row = $5`,
            [
              context.tenantId,
              importId,
              update.sheet,
              JSON.stringify({ salaryVersionId: update.salaryVersionId }),
              update.row,
            ],
          );
        } else {
          await client.query(
            `UPDATE employee_import_rows SET outcome = 'REJECT', reason = $4
              WHERE tenant_id = $1 AND batch_id = $2 AND sheet_name = $3 AND sheet_row = $5`,
            [context.tenantId, importId, update.sheet, update.reason, update.row],
          );
        }
      }
      const updated = await client.query(
        `UPDATE employee_import_batches
            SET status = 'COMMITTED', committed_at = now(), committed_by = $3, summary = $4::jsonb
          WHERE tenant_id = $1 AND id = $2 AND source = $5 AND status = 'PREVIEWED'
          RETURNING id`,
        [context.tenantId, importId, context.userId, JSON.stringify(summary), SOURCE],
      );
      if (updated.rows.length === 0) return false;
      await writeAuditLog(client, {
        tenantId: context.tenantId,
        actorId: context.userId,
        action: 'salary_import.committed',
        entity: 'salary_import',
        entityId: importId,
        after: {
          importId,
          versions: versions.length,
          committed,
        },
      });
      return true;
    });
    if (!finalized) {
      // Another commit finished first: answer with what it recorded.
      const current = await this.db.withTenant(context.tenantId, async (client) => {
        const batch = await client.query(
          `SELECT summary FROM employee_import_batches WHERE tenant_id = $1 AND id = $2 AND source = $3`,
          [context.tenantId, importId, SOURCE],
        );
        return (batch.rows[0]?.summary ?? summary) as Record<string, unknown>;
      });
      return { importId, status: 'COMMITTED', alreadyCommitted: true, ...current };
    }
    return { importId, status: 'COMMITTED', alreadyCommitted: false, ...summary };
  }
}

// --------------------------------------------------------------------
// the mapping and the header
// --------------------------------------------------------------------

/** Find the salary header row in the first rows of a sheet, or null. */
function findHeaderLayout(sheet: WorkbookSheet): HeaderLayout | null {
  const limit = Math.min(sheet.rows.length, HEADER_SCAN_ROWS);
  for (let index = 0; index < limit; index += 1) {
    const headers = (sheet.rows[index] ?? []).map((cell) => normalizeHeader(cell?.raw));
    const codeColumn = findCodeColumn(headers);
    if (codeColumn < 0) continue;
    const columns: MappedColumn[] = [];
    const assigned = new Set<string>();
    headers.forEach((header, column) => {
      if (!header) return;
      const mapping = SALARY_COLUMNS.find(
        (candidate) => !assigned.has(candidate.code) && candidate.aliases.includes(header),
      );
      if (mapping) {
        assigned.add(mapping.code);
        columns.push({ column, header, mapping });
      }
    });
    // A salary table has a Basic (or Basic + DA) column. Without it this is
    // some other table that happens to have a code column, not a salary sheet.
    if (!assigned.has('BASIC')) continue;
    const effectiveDateColumn = headers.findIndex((header) =>
      EFFECTIVE_DATE_HEADERS.includes(header),
    );
    return {
      headerIndex: index,
      codeColumn,
      effectiveDateColumn: effectiveDateColumn >= 0 ? effectiveDateColumn : null,
      effectiveDateHeader:
        effectiveDateColumn >= 0 ? (headers[effectiveDateColumn] ?? null) : null,
      fixedInhandColumn: headers.includes('fixed inhand') ? headers.indexOf('fixed inhand') : null,
      columns,
    };
  }
  return null;
}

/** The employee-code column, preferring a real code over a serial number. */
function findCodeColumn(headers: readonly string[]): number {
  for (const aliases of [CODE_HEADERS, CODE_FALLBACK_HEADERS]) {
    const index = headers.findIndex((header) => aliases.includes(header));
    if (index >= 0) return index;
  }
  return -1;
}

/** The sheet the operator named, or the first one that looks like a salary sheet. */
function selectSheet(
  sheets: WorkbookSheet[],
  requested: string | undefined,
): { sheet: WorkbookSheet; layout: HeaderLayout } {
  if (requested) {
    const sheet = sheets.find((candidate) => candidate.name === requested);
    if (!sheet) throw new BadRequestException(`sheet "${requested.slice(0, 80)}" is not in the workbook`);
    const layout = findHeaderLayout(sheet);
    if (!layout) {
      throw new BadRequestException(
        `sheet "${requested.slice(0, 80)}" has no salary header row (an employee code column and a Basic + DA column)`,
      );
    }
    return { sheet, layout };
  }
  for (const sheet of sheets) {
    const layout = findHeaderLayout(sheet);
    if (layout) return { sheet, layout };
  }
  throw new BadRequestException(
    'no sheet in the workbook has a salary header row (an employee code column and a Basic + DA column)',
  );
}

// --------------------------------------------------------------------
// staging one row
// --------------------------------------------------------------------

interface StageInput {
  sheetName: string;
  rowNumber: number;
  cells: WorkbookCell[];
  layout: HeaderLayout;
  employeeByCode: Map<string, { id: string; employee_code: string; full_name: string }>;
  latestVersions: Map<string, ExistingVersion>;
  duplicateCodes: Set<string>;
  defaultValidFrom: string;
}

/**
 * Decide one row's outcome.
 *
 * A blank row is skipped (row null). Everything else becomes one of the five
 * staged outcomes, with a machine reason that never quotes a cell.
 */
function stageRow(input: StageInput): { row: StagedRow | null; issues: SalaryIssue[] } {
  const { cells, layout } = input;
  const issues: SalaryIssue[] = [];
  const code = cellText(cells[layout.codeColumn]).trim();
  const base = {
    sheetName: input.sheetName,
    sheetRow: input.rowNumber,
    employeeCode: code || null,
    fullName: null as string | null,
    employeeId: null as string | null,
  };
  const reject = (reason: string, message: string, column: string | null = null) => {
    issues.push({ sheet: input.sheetName, row: input.rowNumber, column, code: reason, message });
    return { row: { ...base, outcome: 'REJECT' as Outcome, reason, data: {} }, issues };
  };

  // The amounts, read exactly (BigInt string arithmetic, never a float).
  const monthly: Record<string, string> = {};
  let invalid: { header: string; code: string | null } | null = null;
  for (const column of layout.columns) {
    const parsed = parseMoneyCell(cells[column.column]?.raw ?? null);
    if (parsed.status === 'EMPTY') continue; // a blank cell is OMITTED, never 0
    if (parsed.status === 'INVALID' || parsed.paise === null) {
      if (!invalid) invalid = { header: column.header, code: parsed.code };
      continue;
    }
    monthly[column.mapping.code] = parsed.paise;
  }

  const rowHasContent = cells.some((cell) => cell.kind !== 'EMPTY');
  if (!code) {
    if (!rowHasContent) return { row: null, issues };
    return reject('CODE_MISSING', 'This row has values but no employee code, so nobody can be paid from it.');
  }

  const employee = input.employeeByCode.get(code);
  if (!employee) {
    return reject('EMPLOYEE_NOT_FOUND', 'No employee in this company has this employee code.');
  }
  base.fullName = employee.full_name;
  base.employeeId = employee.id;

  if (input.duplicateCodes.has(code)) {
    return reject(
      'DUPLICATE_CODE_IN_FILE',
      'This employee code appears more than once in the file; a person must decide which row is right.',
    );
  }
  if (invalid) {
    return reject(
      'SALARY_AMOUNT_INVALID',
      invalid.code === 'MONEY_NEGATIVE'
        ? 'This amount is negative; a salary component cannot be.'
        : 'This amount is not a rupee amount with at most two decimals.',
      invalid.header,
    );
  }
  const amounts = Object.values(monthly);
  if (amounts.length === 0 || amounts.every((amount) => amount === '0')) {
    return reject('NO_SALARY_AMOUNTS', 'No salary amount in this row: nothing could be paid from it.');
  }

  // The effective date: the row's own column wins when the sheet has one,
  // otherwise the operator's validFrom. A date that cannot be read is a row
  // error - never a fallback to today.
  let validFrom = input.defaultValidFrom;
  if (layout.effectiveDateColumn !== null) {
    const cell = cells[layout.effectiveDateColumn];
    if (cell && cell.kind !== 'EMPTY') {
      const parsed = parseSpreadsheetDate(cell.raw);
      if (!parsed.value) {
        return reject(
          'SALARY_EFFECTIVE_DATE_INVALID',
          'The effective date in this row could not be read.',
          layout.effectiveDateHeader,
        );
      }
      validFrom = parsed.value;
      if (parsed.status === 'AMBIGUOUS') {
        issues.push({
          sheet: input.sheetName,
          row: input.rowNumber,
          column: null,
          code: 'SALARY_EFFECTIVE_DATE_AMBIGUOUS',
          message: 'The effective date can be read two ways; day-first was used.',
        });
      }
    }
  }

  const components: ComponentDef[] = [];
  for (const definition of SALARY_COLUMNS) {
    if (monthly[definition.code] === undefined) continue;
    components.push(componentDef(definition));
  }
  const ctcPaise = (sumPaise(monthly) * 12n).toString();

  const existing = input.latestVersions.get(employee.id) ?? null;
  let outcome: Outcome;
  if (!existing) {
    outcome = 'CREATE';
  } else if (sameMonthly(existing.monthly, monthly) && effectiveOn(existing, validFrom)) {
    // The salary this file would write is already in force on that date:
    // re-importing the same file must change nothing (and create no second
    // salary version).
    outcome = 'UNCHANGED';
  } else if (existing.validTo === null && validFrom <= existing.validFrom) {
    return reject(
      'EFFECTIVE_DATE_NOT_AFTER_EXISTING',
      "The effective date is not after the employee's current salary version, so a new version cannot be applied.",
    );
  } else {
    outcome = 'UPDATE';
  }

  const data: Record<string, unknown> = {
    validFrom,
    structureId: existing?.structureId ?? null,
    ctcPaise,
    ctcDerivation: 'monthly component sum x 12',
    components: { components, monthly },
  };
  return {
    row: { ...base, outcome, reason: null, data },
    issues,
  };
}

/** The ComponentDef of one mapped column. */
function componentDef(column: SalaryColumn): ComponentDef {
  return {
    code: column.code,
    name: column.name,
    kind: 'EARNING',
    source: 'FIXED',
    rounding: 'PAISE_HALF_UP',
    prorate: true,
    balancing: false,
    character: column.character,
    exemptUnder: column.exemptUnder,
  };
}

/** The component sum, in paise, exactly. */
function sumPaise(monthly: Record<string, string>): bigint {
  let total = 0n;
  for (const amount of Object.values(monthly)) total += BigInt(amount);
  return total;
}

/** Are the two monthly maps the same amounts, code for code? */
function sameMonthly(existing: Record<string, string>, incoming: Record<string, string>): boolean {
  const keys = Object.keys(existing);
  if (keys.length !== Object.keys(incoming).length) return false;
  for (const [code, amount] of Object.entries(incoming)) {
    if (existing[code] !== amount) return false;
  }
  return true;
}

/** Is the existing version already in force on the given date? */
function effectiveOn(version: ExistingVersion, date: string): boolean {
  if (version.validFrom === date) return true;
  if (version.validFrom > date) return false;
  return version.validTo === null || version.validTo >= date;
}

/** The text of a cell, whether or not the row is that long. */
function cellText(cell: WorkbookCell | undefined): string {
  return cell?.text ?? '';
}

// --------------------------------------------------------------------
// the request
// --------------------------------------------------------------------

/** `validFrom` and `sheet` from the mappings object, checked. */
function readMappings(input: unknown): SalaryMappings {
  if (input === undefined || input === null) return {};
  if (typeof input !== 'object' || Array.isArray(input)) {
    throw new BadRequestException('mappings must be an object');
  }
  const raw = input as Record<string, unknown>;
  const out: SalaryMappings = {};
  if (raw.validFrom !== undefined && raw.validFrom !== null && raw.validFrom !== '') {
    if (!isDateString(raw.validFrom)) {
      throw new BadRequestException('mappings.validFrom must be a YYYY-MM-DD date');
    }
    out.validFrom = raw.validFrom;
  }
  if (raw.sheet !== undefined && raw.sheet !== null && raw.sheet !== '') {
    out.sheet = String(raw.sheet).slice(0, 200);
  }
  return out;
}

/** The body of the salary version a staged row writes: exactly what it staged. */
function salaryVersionBody(data: any): Record<string, unknown> {
  const body: Record<string, unknown> = {
    ctcPaise: String(data?.ctcPaise ?? ''),
    components: data?.components,
    validFrom: data?.validFrom,
  };
  if (data?.structureId) body.structureId = String(data.structureId);
  return body;
}

// --------------------------------------------------------------------
// responses and helpers
// --------------------------------------------------------------------

function requireUuid(value: string, field: string): void {
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(String(value))) {
    throw new BadRequestException(`${field} must be a uuid`);
  }
}

function countsOf(rows: StagedRow[]): {
  create: number;
  update: number;
  unchanged: number;
  needsDecision: number;
  rejected: number;
} {
  const counts = { create: 0, update: 0, unchanged: 0, needsDecision: 0, rejected: 0 };
  for (const row of rows) {
    if (row.outcome === 'CREATE') counts.create += 1;
    else if (row.outcome === 'UPDATE') counts.update += 1;
    else if (row.outcome === 'UNCHANGED') counts.unchanged += 1;
    else if (row.outcome === 'NEEDS_DECISION') counts.needsDecision += 1;
    else counts.rejected += 1;
  }
  return counts;
}

function responseRow(row: StagedRow): Record<string, unknown> {
  const components = row.data.components as { monthly?: Record<string, string> } | undefined;
  return {
    sheet: row.sheetName,
    row: row.sheetRow,
    employeeCode: row.employeeCode,
    fullName: row.fullName,
    outcome: row.outcome,
    reason: row.reason,
    employeeId: row.employeeId,
    validFrom: row.data.validFrom,
    ctcPaise: row.data.ctcPaise,
    monthly: components?.monthly,
    fixedInhand: row.data.fixedInhand ?? null,
  };
}

function responseRowDb(row: {
  sheet_name: string;
  sheet_row: number;
  outcome: string;
  reason: string | null;
  employee_code: string | null;
  full_name: string | null;
  employee_id: string | null;
  data: any;
}): Record<string, unknown> {
  return {
    sheet: row.sheet_name,
    row: row.sheet_row,
    employeeCode: row.employee_code,
    fullName: row.full_name,
    outcome: row.outcome,
    reason: row.reason,
    employeeId: row.employee_id,
    salaryVersionId: row.data?.salaryVersionId ?? null,
    fixedInhand: row.data?.fixedInhand ?? null,
  };
}

function shapeBatch(row: any): Record<string, unknown> {
  return {
    importId: row.id,
    status: row.status,
    source: row.source,
    fileName: row.file_name,
    fileSha256: row.file_sha256,
    mappings: row.mappings,
    sheets: row.sheet_summary,
    issues: row.issues,
    summary: row.summary,
    createdBy: row.created_by,
    createdAt: row.created_at,
    committedAt: row.committed_at,
    committedBy: row.committed_by,
  };
}

/**
 * A failure, as a machine reason.
 *
 * No cell value ever travels: our own validation messages name fields, and a
 * database error becomes its SQLSTATE.
 */
function failureReason(error: unknown): string {
  if (error instanceof ValidationError) return `INVALID:${error.message}`.slice(0, 300);
  if (error instanceof HttpException) {
    const response = error.getResponse();
    const message = typeof response === 'string' ? response : (response as { message?: unknown }).message;
    return `WRITE_FAILED:${String(message ?? error.message).slice(0, 200)}`;
  }
  if (
    error !== null &&
    typeof error === 'object' &&
    'code' in error &&
    typeof (error as { code?: unknown }).code === 'string'
  ) {
    return `WRITE_FAILED:${(error as { code: string }).code}`;
  }
  return 'WRITE_FAILED';
}
