/**
 * The onboarding workbook, staged and then committed.
 *
 * O4 in two steps, because an operator who has 300 rows in a file must see
 * what the file will do BEFORE it does it:
 *
 *   PREVIEW  reads the workbook once, decides an outcome per row, and stores
 *            the normalised rows. Nothing is written to `employees`.
 *   COMMIT   writes the rows the preview marked CREATE (and fills the empty
 *            fields of the rows marked UPDATE), one employee at a time, and
 *            records what each row became. A second commit returns the first
 *            one's summary - it never writes twice.
 *
 * Two rules shape everything here:
 *
 *   - the workbook is not stored. Only a sha256 of its bytes survives;
 *   - an identifier is never stored in the clear. PAN, UAN, ESIC, the PF
 *     account number and the bank account number are encrypted before they
 *     land in `employee_import_rows`, and an Aadhaar is reduced to its last
 *     four digits and a keyed HMAC the moment it is read.
 */
import { BadRequestException, Inject, Injectable, NotFoundException } from '@nestjs/common';
import { createHash, createHmac } from 'node:crypto';
import type pg from 'pg';
import writeXlsxFile from 'write-excel-file/node';
import {
  parseOnboardingWorkbook,
  readWorkbook,
  type OnboardingIssue,
  type ParsedEmployeeRow,
  type ParsedSheet,
  type WorkbookSheet,
} from '@hrms/importers';
import { writeAuditLog } from '../audit/audit-log.js';
import { validateIfsc } from '../common/ifsc.js';
import { isSpreadsheetFormula } from '../common/spreadsheet.js';
import {
  decryptIdentifierSafe,
  encryptIdentifier,
  loadIdentifierEncryptionKey,
} from '../common/crypto.js';
import { ValidationError } from '../common/validation.js';
import { DatabaseService } from '../db/database.service.js';
import { EmployeesService } from '../employees/employees.service.js';
import { isValidEmail, isEmploymentType } from '../employees/employees.validation.js';
import type { TenantContext } from '../tenancy/tenant-context.js';

/** The largest workbook the preview will read, in bytes. */
const MAX_WORKBOOK_BYTES = 20 * 1024 * 1024;

/** A row holds at most this many rows in a response; the export is unbounded. */
const ROW_PAGE_LIMIT = 2000;

export const IMPORT_XLSX_CONTENT_TYPE =
  'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet';

type Outcome = 'CREATE' | 'UPDATE' | 'UNCHANGED' | 'NEEDS_DECISION' | 'REJECT';

interface SheetMapping {
  locationId?: string;
  employmentType?: string;
}

interface Mappings {
  locationId?: string;
  employmentType?: string;
  bySheet?: Record<string, SheetMapping>;
}

interface StagedRow {
  sheetName: string;
  sheetRow: number;
  outcome: Outcome;
  reason: string | null;
  employeeCode: string | null;
  fullName: string | null;
  data: Record<string, unknown>;
}

interface ExistingEmployee {
  id: string;
  employee_code: string;
  full_name: string;
  father_name: string | null;
  mobile: string | null;
  email: string | null;
  date_of_birth: string | null;
  gender: string | null;
  date_of_joining: string | null;
  location_id: string | null;
  pan: string | null;
  uan: string | null;
  esic_ip_number: string | null;
  pf_account_number: string | null;
  employment_type: string | null;
}

/**
 * The tenant's employees, in the shapes an incoming row is matched against.
 *
 * Identity is code first; then PAN, then UAN; then the name + date of birth +
 * father's name. A match on any of the later keys is never a merge - it is a
 * NEEDS_DECISION, because only a person can say whether it is the same human.
 * The encrypted identifiers are decrypted in memory for this comparison; they
 * are never stored or returned in the clear.
 */
interface ExistingDirectory {
  byCode: Map<string, ExistingEmployee>;
  byPan: Map<string, string>;
  byUan: Map<string, string>;
  byNearMatch: Map<string, string>;
}

@Injectable()
export class EmployeeImportsService {
  constructor(
    @Inject(DatabaseService) private readonly db: DatabaseService,
    @Inject(EmployeesService) private readonly employees: EmployeesService,
  ) {}

  // ------------------------------------------------------------------
  // preview
  // ------------------------------------------------------------------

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

    let sheets: WorkbookSheet[];
    try {
      sheets = await readWorkbook(workbook);
    } catch (error) {
      throw new BadRequestException(
        `the workbook could not be read: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
    const parsed = parseOnboardingWorkbook(sheets);
    const fileSha256 = createHash('sha256').update(workbook).digest('hex');

    return this.db.withTenant(context.tenantId, async (client) => {
      // An attendance workbook is not an employee workbook. Refusing it here,
      // by name of the endpoint that owns it, is better than staging zero rows
      // and telling the operator the file was fine.
      const employeeRows = parsed.sheets
        .filter((sheet) => sheet.kind === 'EMPLOYEE' || sheet.kind === 'APPRENTICE')
        .reduce((total, sheet) => total + sheet.rows.length, 0);
      if (employeeRows === 0) {
        const hasAttendance = parsed.sheets.some((sheet) => sheet.kind === 'ATTENDANCE');
        throw new BadRequestException(
          hasAttendance
            ? 'the workbook holds no employee rows: attendance sheets belong to POST /v1/attendance/import/xlsx'
            : 'the workbook holds no employee rows',
        );
      }

      // A sheet with data rows must say where its people work: a preview that
      // could never be committed is a lie.
      for (const sheet of parsed.sheets) {
        if (sheet.rows.length === 0) continue;
        const mapping = sheetMapping(mappings, sheet.name);
        if (!mapping.locationId) {
          throw new BadRequestException(
            `mappings.locationId is required for sheet "${sheet.name}" (${sheet.rows.length} rows): the work location decides the statutory state of every employee on it`,
          );
        }
      }

      const existing = await this.existingDirectory(client, context.tenantId);

      const staged: StagedRow[] = [];
      const issues: OnboardingIssue[] = [...parsed.issues];
      let rowNumber = 0;
      // Cross-row rules: a code that appears more than once in the file is a
      // decision for a person, not a silent "first one wins".
      const codeCounts = new Map<string, number>();
      for (const sheet of parsed.sheets) {
        for (const row of sheet.rows) {
          if (row.employeeCode) codeCounts.set(row.employeeCode, (codeCounts.get(row.employeeCode) ?? 0) + 1);
        }
      }
      const seen = new Set<string>();

      for (const sheet of parsed.sheets) {
        for (const row of sheet.rows) {
          rowNumber += 1;
          const mapping = sheetMapping(mappings, sheet.name);
          const result = this.stageRow(
            sheet,
            row,
            mapping,
            existing,
            (codeCounts.get(row.employeeCode ?? '') ?? 0) > 1,
            seen,
          );
          staged.push(result.row);
          if (result.aadhaarIssue) issues.push(result.aadhaarIssue);
        }
      }

      const created = await client.query<{ id: string }>(
        `INSERT INTO employee_import_batches
           (tenant_id, file_name, file_sha256, mappings, sheet_summary, issues, summary, created_by)
         VALUES ($1, $2, $3, $4::jsonb, $5::jsonb, $6::jsonb, $7::jsonb, $8)
         RETURNING id`,
        [
          context.tenantId,
          options.fileName ?? null,
          fileSha256,
          JSON.stringify(mappings),
          JSON.stringify(
            parsed.sheets.map((sheet) => ({
              name: sheet.name,
              kind: sheet.kind,
              headerRow: sheet.headerRow,
              columns: sheet.columns.filter((column) => column.field).length,
              rows: sheet.rows.length,
            })),
          ),
          JSON.stringify(issues),
          JSON.stringify(countsOf(staged)),
          context.userId,
        ],
      );
      const importId = created.rows[0]!.id;

      for (const row of staged) {
        await client.query(
          `INSERT INTO employee_import_rows
             (tenant_id, batch_id, sheet_name, sheet_row, outcome, reason, employee_code, full_name, data)
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9::jsonb)`,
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
          ],
        );
      }

      await writeAuditLog(client, {
        tenantId: context.tenantId,
        actorId: context.userId,
        action: 'employee_import.previewed',
        entity: 'employee_import',
        entityId: importId,
        after: {
          fileSha256,
          sheets: parsed.sheets.length,
          rows: staged.length,
          counts: countsOf(staged),
        },
      });

      return {
        importId,
        status: 'PREVIEWED',
        sheets: parsed.sheets.map((sheet) => ({
          name: sheet.name,
          kind: sheet.kind,
          headerRow: sheet.headerRow,
          rows: sheet.rows.length,
        })),
        counts: countsOf(staged),
        issues: issuesForResponse(issues),
        rows: staged.slice(0, ROW_PAGE_LIMIT).map(responseRow),
      };
    });
  }

  /**
   * Decide one row's outcome, and build the payload the commit will write.
   *
   * The payload holds no clear identifier: PAN, UAN, ESIC, PF and the bank
   * account are encrypted here, and the Aadhaar is reduced to last4 + HMAC.
   */
  private stageRow(
    sheet: ParsedSheet,
    row: ParsedEmployeeRow,
    mapping: SheetMapping,
    existing: ExistingDirectory,
    codeIsDuplicated: boolean,
    seen: Set<string>,
  ): { row: StagedRow; aadhaarIssue: OnboardingIssue | null } {
    const base = {
      sheetName: sheet.name,
      sheetRow: row.row,
      employeeCode: row.employeeCode,
      fullName: row.fullName,
    };
    const errors = row.issues.filter((issue) => issue.severity === 'error');
    if (errors.length > 0) {
      return { row: { ...base, outcome: 'REJECT', reason: errors[0]!.code, data: {} }, aadhaarIssue: null };
    }
    if (!row.employeeCode) {
      return {
        row: {
          ...base,
          outcome: 'REJECT',
          reason: sheet.kind === 'APPRENTICE' ? 'CODE_MISSING_APPRENTICE' : 'CODE_MISSING',
          data: {},
        },
        aadhaarIssue: null,
      };
    }
    if (!row.fullName) {
      return { row: { ...base, outcome: 'REJECT', reason: 'NAME_MISSING', data: {} }, aadhaarIssue: null };
    }
    // A UAN, PF account or ESIC number shared by two rows with different
    // names is a decision, never a merge (the parser reported it on both).
    const duplicateIdentifier = row.issues.find((issue) =>
      issue.code.startsWith('DUPLICATE_'),
    );
    if (duplicateIdentifier) {
      return {
        row: { ...base, outcome: 'NEEDS_DECISION', reason: duplicateIdentifier.code, data: {} },
        aadhaarIssue: null,
      };
    }
    if (codeIsDuplicated || seen.has(row.employeeCode)) {
      seen.add(row.employeeCode);
      return {
        row: {
          ...base,
          outcome: 'NEEDS_DECISION',
          reason: 'DUPLICATE_CODE_IN_FILE',
          data: {},
        },
        aadhaarIssue: null,
      };
    }
    seen.add(row.employeeCode);

    let aadhaarIssue: OnboardingIssue | null = null;
    let aadhaarLast4: string | null = null;
    let aadhaarHmac: string | null = null;
    if (row.aadhaar) {
      const scanned = scanAadhaar(row.aadhaar);
      aadhaarLast4 = scanned.last4;
      aadhaarHmac = scanned.hmac;
      if (!scanned.valid) {
        aadhaarIssue = {
          severity: 'warning',
          code: 'AADHAAR_CHECKSUM_INVALID',
          sheet: sheet.name,
          row: row.row,
          column: row.sourceColumns['aadhaar'] ?? null,
          field: 'aadhaar',
          message: 'The Aadhaar number in this row does not pass its checksum, so it was kept only as a reference and not trusted.',
        };
      }
    }
    if (row.pan && !/^[A-Z]{5}[0-9]{4}[A-Z]$/.test(row.pan)) {
      return { row: { ...base, outcome: 'REJECT', reason: 'PAN_FORMAT_INVALID', data: {} }, aadhaarIssue };
    }
    if (row.ifsc) {
      const check = validateIfsc(row.ifsc);
      if (!check.ok) {
        return { row: { ...base, outcome: 'REJECT', reason: 'IFSC_INVALID', data: {} }, aadhaarIssue };
      }
    }
    if (row.email && !isValidEmail(row.email)) {
      return { row: { ...base, outcome: 'REJECT', reason: 'EMAIL_INVALID', data: {} }, aadhaarIssue };
    }

    const employmentType = mapping.employmentType ?? row.employmentTypeHint ?? 'REGULAR';
    const data: Record<string, unknown> = {
      employeeCode: row.employeeCode,
      fullName: row.fullName,
      fatherName: row.fatherName,
      dateOfBirth: row.dateOfBirth,
      gender: row.gender,
      dateOfJoining: row.dateOfJoining,
      dateOfExit: row.dateOfExit,
      mobile: row.mobile,
      email: row.email,
      locationId: mapping.locationId,
      employmentType,
      pan: encrypt(row.pan),
      uan: encrypt(row.uan),
      esicNumber: encrypt(row.esicNumber),
      pfAccountNumber: encrypt(row.pfAccountNumber),
      bankAccountNumber: encrypt(row.bankAccountNumber),
      ifsc: row.ifsc,
      bankName: row.bankName,
      address: buildAddress(row),
      designation: row.designation,
      qualification: row.qualification,
      aadhaarLast4,
      aadhaarHmac,
      apprentice: {
        contractNumber: row.contractNumber,
        studentId: row.studentId,
        stipendPaise: row.stipendPaise,
      },
    };

    const before = existing.byCode.get(row.employeeCode);
    if (!before) {
      // No code match. A PAN, a UAN, or the name + date of birth + father's
      // name may still point at somebody already here: that is a decision for
      // a person, never an automatic merge and never a second employee.
      if (row.pan && existing.byPan.has(row.pan)) {
        return { row: { ...base, outcome: 'NEEDS_DECISION', reason: 'MATCHES_EXISTING_BY_PAN', data }, aadhaarIssue };
      }
      if (row.uan && existing.byUan.has(row.uan)) {
        return { row: { ...base, outcome: 'NEEDS_DECISION', reason: 'MATCHES_EXISTING_BY_UAN', data }, aadhaarIssue };
      }
      const near = nearMatchKey(row.fullName, row.dateOfBirth, row.fatherName);
      if (near && existing.byNearMatch.has(near)) {
        return { row: { ...base, outcome: 'NEEDS_DECISION', reason: 'NEAR_MATCH_NAME_DOB_FATHER', data }, aadhaarIssue };
      }
      return { row: { ...base, outcome: 'CREATE', reason: null, data }, aadhaarIssue };
    }

    // The employee exists. Only EMPTY fields are filled; a value that differs
    // from one a human already set is a decision, never an overwrite.
    const fill: Record<string, unknown> = {};
    const differs: string[] = [];
    const consider = (field: string, incoming: unknown, stored: unknown) => {
      if (incoming === null || incoming === undefined || incoming === '') return;
      const storedText = stored === null || stored === undefined ? '' : String(stored);
      if (storedText === '') {
        fill[field] = incoming;
        return;
      }
      if (storedText !== String(incoming)) differs.push(field);
    };
    consider('fatherName', row.fatherName, before.father_name);
    consider('mobile', row.mobile, before.mobile);
    consider('email', row.email, before.email);
    consider('dateOfBirth', row.dateOfBirth, before.date_of_birth);
    consider('gender', row.gender, before.gender);
    consider('pan', row.pan, decryptIdentifierSafe(before.pan));
    consider('uan', row.uan, decryptIdentifierSafe(before.uan));
    consider('esicNumber', row.esicNumber, decryptIdentifierSafe(before.esic_ip_number));
    consider('pfAccountNumber', row.pfAccountNumber, decryptIdentifierSafe(before.pf_account_number));
    consider('employmentType', employmentType, before.employment_type);
    consider('locationId', mapping.locationId, before.location_id);

    if (differs.length > 0) {
      return {
        row: {
          ...base,
          outcome: 'NEEDS_DECISION',
          reason: `WOULD_OVERWRITE:${differs.join(',')}`,
          data,
        },
        aadhaarIssue,
      };
    }
    if (Object.keys(fill).length > 0) {
      return { row: { ...base, outcome: 'UPDATE', reason: null, data: { ...data, fill } }, aadhaarIssue };
    }
    return { row: { ...base, outcome: 'UNCHANGED', reason: null, data }, aadhaarIssue };
  }

  private async existingDirectory(
    client: pg.PoolClient,
    tenantId: string,
  ): Promise<ExistingDirectory> {
    const rows = await client.query<ExistingEmployee>(
      `SELECT id, employee_code, full_name, father_name, mobile, email,
              date_of_birth::text AS date_of_birth, gender, date_of_joining::text AS date_of_joining,
              location_id, pan, uan, esic_ip_number, pf_account_number, employment_type
         FROM employees
        WHERE tenant_id = $1`,
      [tenantId],
    );
    const directory: ExistingDirectory = {
      byCode: new Map(),
      byPan: new Map(),
      byUan: new Map(),
      byNearMatch: new Map(),
    };
    for (const row of rows.rows) {
      directory.byCode.set(row.employee_code, row);
      const pan = decryptIdentifierSafe(row.pan);
      if (pan) directory.byPan.set(pan, row.employee_code);
      const uan = decryptIdentifierSafe(row.uan);
      if (uan) directory.byUan.set(uan, row.employee_code);
      const near = nearMatchKey(row.full_name, row.date_of_birth, row.father_name);
      if (near) directory.byNearMatch.set(near, row.employee_code);
    }
    return directory;
  }

  // ------------------------------------------------------------------
  // read, commit
  // ------------------------------------------------------------------

  async get(context: TenantContext, importId: string): Promise<unknown> {
    requireUuid(importId, 'import id');
    return this.db.withTenant(context.tenantId, async (client) => {
      const batch = await client.query(
        `SELECT id, status, source, file_name, file_sha256, mappings, sheet_summary, issues, summary,
                created_by, created_at, committed_at, committed_by
           FROM employee_import_batches WHERE tenant_id = $1 AND id = $2`,
        [context.tenantId, importId],
      );
      if (batch.rows.length === 0) throw new NotFoundException('import not found');
      const rows = await client.query(
        `SELECT sheet_name, sheet_row, outcome, reason, employee_code, full_name, employee_id
           FROM employee_import_rows
          WHERE tenant_id = $1 AND batch_id = $2
          ORDER BY sheet_name, sheet_row
          LIMIT $3`,
        [context.tenantId, importId, ROW_PAGE_LIMIT],
      );
      return { ...shapeBatch(batch.rows[0]), rows: rows.rows.map(responseRowDb) };
    });
  }

  async commit(context: TenantContext, importId: string): Promise<unknown> {
    requireUuid(importId, 'import id');
    return this.db.withTenant(context.tenantId, async (client) => {
      const locked = await client.query(
        `SELECT id, status, summary FROM employee_import_batches
          WHERE tenant_id = $1 AND id = $2 FOR UPDATE`,
        [context.tenantId, importId],
      );
      if (locked.rows.length === 0) throw new NotFoundException('import not found');
      // Idempotent by state: a committed batch answers with what it did.
      if (locked.rows[0].status === 'COMMITTED') {
        return { importId, status: 'COMMITTED', alreadyCommitted: true, ...locked.rows[0].summary };
      }

      const rows = await client.query<{
        sheet_name: string;
        sheet_row: number;
        outcome: Outcome;
        employee_code: string | null;
        data: any;
        employee_id: string | null;
      }>(
        `SELECT sheet_name, sheet_row, outcome, employee_code, data, employee_id
           FROM employee_import_rows
          WHERE tenant_id = $1 AND batch_id = $2
          ORDER BY sheet_name, sheet_row`,
        [context.tenantId, importId],
      );

      const summary = { create: 0, created: 0, update: 0, updated: 0, unchanged: 0, needsDecision: 0, rejected: 0, failed: 0 };
      const failures: Array<{ sheet: string; row: number; reason: string }> = [];

      for (const row of rows.rows) {
        if (row.outcome === 'UNCHANGED') summary.unchanged += 1;
        else if (row.outcome === 'NEEDS_DECISION') summary.needsDecision += 1;
        else if (row.outcome === 'REJECT') summary.rejected += 1;
        else if (row.outcome === 'CREATE') {
          summary.create += 1;
          // One savepoint per row: a row that cannot be written is undone
          // alone, and the rows after it still commit.
          await client.query('SAVEPOINT import_row');
          try {
            const created = (await this.employees.create(
              context.tenantId,
              employeeBody(row.data),
              client,
            )) as { id: string };
            summary.created += 1;
            await client.query(
              `UPDATE employee_import_rows SET employee_id = $4
                WHERE tenant_id = $1 AND batch_id = $2 AND sheet_name = $3 AND sheet_row = $5`,
              [context.tenantId, importId, row.sheet_name, created.id, row.sheet_row],
            );
            await client.query('RELEASE SAVEPOINT import_row');
          } catch (error) {
            await client.query('ROLLBACK TO SAVEPOINT import_row');
            summary.failed += 1;
            const reason = failureReason(error);
            failures.push({ sheet: row.sheet_name, row: row.sheet_row, reason });
            await client.query(
              `UPDATE employee_import_rows SET outcome = 'REJECT', reason = $4
                WHERE tenant_id = $1 AND batch_id = $2 AND sheet_name = $3 AND sheet_row = $5`,
              [context.tenantId, importId, row.sheet_name, reason, row.sheet_row],
            );
          }
        } else if (row.outcome === 'UPDATE') {
          summary.update += 1;
          await client.query('SAVEPOINT import_row');
          try {
            const employeeId = await this.findEmployeeId(client, context.tenantId, row.employee_code);
            if (!employeeId) throw new ValidationError('employee not found');
            await this.employees.patch(context.tenantId, employeeId, row.data.fill ?? {}, client);
            summary.updated += 1;
            await client.query(
              `UPDATE employee_import_rows SET employee_id = $4
                WHERE tenant_id = $1 AND batch_id = $2 AND sheet_name = $3 AND sheet_row = $5`,
              [context.tenantId, importId, row.sheet_name, employeeId, row.sheet_row],
            );
            await client.query('RELEASE SAVEPOINT import_row');
          } catch (error) {
            await client.query('ROLLBACK TO SAVEPOINT import_row');
            summary.failed += 1;
            const reason = failureReason(error);
            failures.push({ sheet: row.sheet_name, row: row.sheet_row, reason });
            await client.query(
              `UPDATE employee_import_rows SET outcome = 'REJECT', reason = $4
                WHERE tenant_id = $1 AND batch_id = $2 AND sheet_name = $3 AND sheet_row = $5`,
              [context.tenantId, importId, row.sheet_name, reason, row.sheet_row],
            );
          }
        }
      }

      await client.query(
        `UPDATE employee_import_batches
            SET status = 'COMMITTED', committed_at = now(), committed_by = $3, summary = $4::jsonb
          WHERE tenant_id = $1 AND id = $2`,
        [context.tenantId, importId, context.userId, JSON.stringify(summary)],
      );
      await writeAuditLog(client, {
        tenantId: context.tenantId,
        actorId: context.userId,
        action: 'employee_import.committed',
        entity: 'employee_import',
        entityId: importId,
        after: summary,
      });
      return { importId, status: 'COMMITTED', alreadyCommitted: false, ...summary, failures };
    });
  }

  private async findEmployeeId(
    client: pg.PoolClient,
    tenantId: string,
    code: string | null,
  ): Promise<string | null> {
    if (!code) return null;
    const row = await client.query<{ id: string }>(
      `SELECT id FROM employees WHERE tenant_id = $1 AND employee_code = $2`,
      [tenantId, code],
    );
    return row.rows[0]?.id ?? null;
  }

  // ------------------------------------------------------------------
  // exports
  // ------------------------------------------------------------------

  async exportRows(context: TenantContext, importId: string): Promise<{ filename: string; content: Buffer }> {
    return this.exportBatch(context, importId, 'rows');
  }

  async exportRejected(context: TenantContext, importId: string): Promise<{ filename: string; content: Buffer }> {
    return this.exportBatch(context, importId, 'rejected');
  }

  private async exportBatch(
    context: TenantContext,
    importId: string,
    kind: 'rows' | 'rejected',
  ): Promise<{ filename: string; content: Buffer }> {
    requireUuid(importId, 'import id');
    return this.db.withTenant(context.tenantId, async (client) => {
      const batch = await client.query(`SELECT id FROM employee_import_batches WHERE tenant_id = $1 AND id = $2`, [
        context.tenantId,
        importId,
      ]);
      if (batch.rows.length === 0) throw new NotFoundException('import not found');
      const rows = await client.query<{
        sheet_name: string;
        sheet_row: number;
        outcome: Outcome;
        reason: string | null;
        employee_code: string | null;
        full_name: string | null;
        employee_id: string | null;
      }>(
        `SELECT sheet_name, sheet_row, outcome, reason, employee_code, full_name, employee_id
           FROM employee_import_rows
          WHERE tenant_id = $1 AND batch_id = $2
            ${kind === 'rejected' ? `AND outcome IN ('REJECT', 'NEEDS_DECISION')` : ''}
          ORDER BY sheet_name, sheet_row`,
        [context.tenantId, importId],
      );

      const header = ['Sheet', 'Row', 'Employee code', 'Name', 'Outcome', 'Reason', 'Employee id'];
      const body = rows.rows.map((row) => [
        safeCell(row.sheet_name),
        row.sheet_row,
        safeCell(row.employee_code),
        safeCell(row.full_name),
        row.outcome,
        safeCell(row.reason),
        row.employee_id ?? '',
      ]);
      const content = await writeXlsxFile([header, ...body], {
        sheet: kind === 'rows' ? 'Rows' : 'Rejected',
      }).toBuffer();

      await writeAuditLog(client, {
        tenantId: context.tenantId,
        actorId: context.userId,
        action: kind === 'rows' ? 'employee_import.rows_exported' : 'employee_import.rejected_exported',
        entity: 'employee_import',
        entityId: importId,
        after: { rows: rows.rows.length },
      });
      return {
        filename: `import-${kind === 'rows' ? 'rows' : 'rejected'}-${importId.slice(0, 8)}.xlsx`,
        content: content as Buffer,
      };
    });
  }
}

// --------------------------------------------------------------------
// helpers
// --------------------------------------------------------------------

function requireUuid(value: string, field: string): void {
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(String(value))) {
    throw new BadRequestException(`${field} must be a uuid`);
  }
}

function readMappings(input: unknown): Mappings {
  if (input === undefined || input === null) return {};
  if (typeof input !== 'object' || Array.isArray(input)) {
    throw new BadRequestException('mappings must be an object');
  }
  const raw = input as Record<string, unknown>;
  const out: Mappings = {};
  if (raw.locationId !== undefined && raw.locationId !== null) {
    requireUuid(String(raw.locationId), 'mappings.locationId');
    out.locationId = String(raw.locationId);
  }
  if (raw.employmentType !== undefined && raw.employmentType !== null) {
    if (!isEmploymentType(raw.employmentType)) {
      throw new BadRequestException('mappings.employmentType is not an employment type');
    }
    out.employmentType = String(raw.employmentType);
  }
  if (raw.bySheet !== undefined && raw.bySheet !== null) {
    if (typeof raw.bySheet !== 'object' || Array.isArray(raw.bySheet)) {
      throw new BadRequestException('mappings.bySheet must be an object');
    }
    out.bySheet = {};
    for (const [sheet, value] of Object.entries(raw.bySheet as Record<string, unknown>)) {
      if (value === null || typeof value !== 'object' || Array.isArray(value)) {
        throw new BadRequestException(`mappings.bySheet["${sheet}"] must be an object`);
      }
      const entry = value as Record<string, unknown>;
      const mapped: SheetMapping = {};
      if (entry.locationId !== undefined && entry.locationId !== null) {
        requireUuid(String(entry.locationId), `mappings.bySheet["${sheet}"].locationId`);
        mapped.locationId = String(entry.locationId);
      }
      if (entry.employmentType !== undefined && entry.employmentType !== null) {
        if (!isEmploymentType(entry.employmentType)) {
          throw new BadRequestException(`mappings.bySheet["${sheet}"].employmentType is not an employment type`);
        }
        mapped.employmentType = String(entry.employmentType);
      }
      out.bySheet[sheet] = mapped;
    }
  }
  return out;
}

function sheetMapping(mappings: Mappings, sheetName: string): SheetMapping {
  const perSheet = mappings.bySheet?.[sheetName] ?? {};
  return {
    locationId: perSheet.locationId ?? mappings.locationId,
    employmentType: perSheet.employmentType ?? mappings.employmentType,
  };
}

function encrypt(value: string | null): string | null {
  return value ? encryptIdentifier(value) : null;
}

/**
 * The key a "this looks like the same person" match is made on.
 *
 * Name and date of birth are required - a name alone matches half a company -
 * and the father's name joins them when the file has it. A match on this key
 * is only ever a NEEDS_DECISION.
 */
function nearMatchKey(
  fullName: string | null,
  dateOfBirth: string | null,
  fatherName: string | null,
): string | null {
  if (!fullName || !dateOfBirth) return null;
  const name = fullName.trim().toLowerCase().replace(/\s+/g, ' ');
  const father = (fatherName ?? '').trim().toLowerCase().replace(/\s+/g, ' ');
  return `${name}|${dateOfBirth}|${father}`;
}

/** The address the row carries, in the shape employees.address expects. */
function buildAddress(row: ParsedEmployeeRow): Record<string, unknown> {
  const lines = row.addressLines.filter((line) => line.trim().length > 0);
  if (lines.length === 0 && !row.city && !row.state) return {};
  const present: Record<string, string> = {};
  if (lines[0]) present.line1 = lines[0].slice(0, 200);
  if (lines.length > 1) present.line2 = lines.slice(1).join(', ').slice(0, 200);
  if (row.city) present.city = row.city.slice(0, 100);
  if (row.state) present.state = row.state.slice(0, 100);
  return { present };
}

/**
 * An Aadhaar, reduced the moment it is read: the last four digits and a keyed
 * HMAC. The full number is returned to nobody.
 */
export function scanAadhaar(value: string): { last4: string; hmac: string; valid: boolean } {
  const digits = String(value).replace(/[\s-]/g, '');
  const key = loadIdentifierEncryptionKey();
  const hmac = createHmac('sha256', key).update(`aadhaar:${digits}`).digest('hex');
  const last4 = digits.slice(-4);
  const valid = /^[2-9][0-9]{11}$/.test(digits) && verhoeffValid(digits);
  return { last4, hmac, valid };
}

/** The Verhoeff checksum an Aadhaar carries. */
const VERHOEFF_D = [
  [0, 1, 2, 3, 4, 5, 6, 7, 8, 9],
  [1, 2, 3, 4, 0, 6, 7, 8, 9, 5],
  [2, 3, 4, 0, 1, 7, 8, 9, 5, 6],
  [3, 4, 0, 1, 2, 8, 9, 5, 6, 7],
  [4, 0, 1, 2, 3, 9, 5, 6, 7, 8],
  [5, 9, 8, 7, 6, 0, 4, 3, 2, 1],
  [6, 5, 9, 8, 7, 1, 0, 4, 3, 2],
  [7, 6, 5, 9, 8, 2, 1, 0, 4, 3],
  [8, 7, 6, 5, 9, 3, 2, 1, 0, 4],
  [9, 8, 7, 6, 5, 4, 3, 2, 1, 0],
];
const VERHOEFF_P = [
  [0, 1, 2, 3, 4, 5, 6, 7, 8, 9],
  [1, 5, 7, 6, 2, 8, 3, 0, 9, 4],
  [5, 8, 0, 3, 7, 9, 6, 1, 4, 2],
  [8, 9, 1, 6, 0, 4, 3, 5, 2, 7],
  [9, 4, 5, 3, 1, 2, 6, 8, 7, 0],
  [4, 2, 8, 6, 5, 7, 3, 9, 0, 1],
  [2, 7, 9, 3, 8, 0, 6, 4, 1, 5],
  [7, 0, 4, 6, 9, 1, 3, 2, 5, 8],
];
function verhoeffValid(digits: string): boolean {
  let c = 0;
  const reversed = digits.split('').reverse().map(Number);
  reversed.forEach((digit, index) => {
    c = VERHOEFF_D[c]![VERHOEFF_P[index % 8]![digit]!]!;
  });
  return c === 0;
}

/**
 * The body employees.create / patch receives from a stored row.
 *
 * On create every value is written; on an update only the `fill` fields are,
 * so a commit can never overwrite what a person already set.
 */
function employeeBody(data: any): Record<string, unknown> {
  return {
    employeeCode: data.employeeCode,
    fullName: data.fullName,
    fatherName: data.fatherName ?? undefined,
    mobile: data.mobile ?? undefined,
    email: data.email ?? undefined,
    dateOfBirth: data.dateOfBirth ?? undefined,
    gender: data.gender ?? undefined,
    dateOfJoining: data.dateOfJoining,
    dateOfExit: data.dateOfExit ?? undefined,
    locationId: data.locationId,
    employmentType: data.employmentType ?? undefined,
    pan: data.pan ? decryptIdentifierSafe(data.pan) : undefined,
    uan: data.uan ? decryptIdentifierSafe(data.uan) : undefined,
    esicIpNumber: data.esicNumber ? decryptIdentifierSafe(data.esicNumber) : undefined,
    pfAccountNumber: data.pfAccountNumber ? decryptIdentifierSafe(data.pfAccountNumber) : undefined,
    // The keyed HMAC, never the number: it lets the same Aadhaar be recognised
    // without the system holding it.
    aadhaarRef: data.aadhaarHmac ?? undefined,
    address: data.address && Object.keys(data.address).length > 0 ? data.address : undefined,
    bankAccounts:
      data.bankAccountNumber && data.ifsc
        ? [
            {
              accountHolder: data.fullName,
              accountNumber: decryptIdentifierSafe(data.bankAccountNumber),
              ifsc: data.ifsc,
              bankName: data.bankName ?? undefined,
              isPrimary: true,
            },
          ]
        : undefined,
  };
}

/** A failure, as a code and (for our own errors) a message with no cell values. */
function failureReason(error: unknown): string {
  if (error instanceof ValidationError) return `INVALID:${error.message}`.slice(0, 300);
  if (error && typeof error === 'object' && 'code' in error && typeof (error as any).code === 'string') {
    return `WRITE_FAILED:${(error as any).code}`;
  }
  return 'WRITE_FAILED';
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

/** An issue as the operator reads it: no cell value ever travels. */
function issuesForResponse(issues: OnboardingIssue[]): OnboardingIssue[] {
  return issues.slice(0, 1000);
}

function responseRow(row: StagedRow): Record<string, unknown> {
  return {
    sheet: row.sheetName,
    row: row.sheetRow,
    employeeCode: row.employeeCode,
    fullName: row.fullName,
    outcome: row.outcome,
    reason: row.reason,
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
}): Record<string, unknown> {
  return {
    sheet: row.sheet_name,
    row: row.sheet_row,
    employeeCode: row.employee_code,
    fullName: row.full_name,
    outcome: row.outcome,
    reason: row.reason,
    employeeId: row.employee_id,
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
 * A cell that a spreadsheet cannot run.
 *
 * The values in these files come from a workbook the operator uploaded, and a
 * rejected row never passed the write-time guard. A value Excel would read as
 * a formula is therefore prefixed with an apostrophe, which Excel shows as
 * text and hides from the formula bar.
 */
function safeCell(value: string | null | undefined): string {
  if (value === null || value === undefined) return '';
  return isSpreadsheetFormula(value) ? `'${value}` : value;
}
