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
import { BadRequestException, ConflictException, HttpException, Inject, Injectable, NotFoundException } from '@nestjs/common';
import { createHash, createHmac, randomUUID } from 'node:crypto';
import type pg from 'pg';
import writeXlsxFile from 'write-excel-file/node';
import {
  CANONICAL_HEADER_ALIASES,
  isRepeatedHeaderRow,
  looksLikeCredentialHeader,
  normalizeHeader,
  parseOnboardingWorkbook,
  parseSpreadsheetDate,
  readWorkbook,
  type OnboardingIssue,
  type ParsedEmployeeRow,
  type ParsedSheet,
  type WorkbookCell,
  type WorkbookSheet,
} from '@hrms/importers';
import { writeAuditLog } from '../audit/audit-log.js';
import {
  MASTER_TEMPLATE_COLUMNS,
  buildMasterEmployeeBody,
  classifyMasterRowKind,
  extractMasterRow,
  findMasterHeaderRow,
  isHelpOrSampleSheetName,
  missingRequiredMasterLabels,
  parseRequiredMasterKeys,
  resolveStateCode,
  type MasterLayoutReport,
} from './master-template-import.js';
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
import { readEmployeeCodePolicy } from '../employees/employee-code-policy.js';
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
  /**
   * Column key -> canonical parser field. A key is a header as written
   * (matched case- and punctuation-insensitively) or a 1-based column number
   * written as digits ("3").
   */
  columnFields?: Record<string, string>;
}

interface Mappings {
  locationId?: string;
  employmentType?: string;
  bySheet?: Record<string, SheetMapping>;
}

/** A saved header mapping, as `employee_import_mappings` holds it. */
interface SavedMapping {
  id: string;
  sheet_name: string;
  header_fingerprint: string;
  label: string;
  column_fields: Record<string, string>;
  location_id: string | null;
  employment_type: string | null;
}

/** A saved mapping with the columns the API returns. */
type SavedMappingDb = SavedMapping & {
  created_by: string | null;
  created_at: Date | string;
  updated_at: Date | string;
};

/** What POST /v1/employee-imports/mappings accepts, after validation. */
interface MappingInput {
  sheetName: string;
  headerFingerprint: string;
  label: string;
  columnFields: Record<string, string>;
  locationId: string | null;
  employmentType: string | null;
}

/**
 * The fields the parser knows, from the parser's own table: a saved mapping
 * can only name a field the onboarding reader actually produces.
 */
const CANONICAL_FIELDS: ReadonlySet<string> = new Set(Object.values(CANONICAL_HEADER_ALIASES));

/**
 * Canonical field -> a header text the parser maps it to (the first alias it
 * declares). A remapped column's header is rewritten to this, so the parser's
 * own readers extract the value.
 */
const HEADER_FOR_FIELD: ReadonlyMap<string, string> = (() => {
  const map = new Map<string, string>();
  for (const [alias, field] of Object.entries(CANONICAL_HEADER_ALIASES)) {
    if (!map.has(field)) map.set(field, alias);
  }
  return map;
})();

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
    // The first read is the layout AS THE FILE HAS IT: its header fingerprints
    // are what a saved mapping is looked up by.
    const parsed = parseOnboardingWorkbook(sheets);
    const fileSha256 = createHash('sha256').update(workbook).digest('hex');

    return this.db.withTenant(context.tenantId, async (client) => {
      // The saved header mappings of this workbook, in ONE query: a row for
      // every (sheet name, header fingerprint) that was saved before. The
      // fingerprint is the layout, so a mapping only ever applies to a sheet
      // whose headers are exactly the ones it was saved for.
      const keyed = parsed.sheets.filter((sheet) => sheet.headerFingerprint !== null);
      const savedRows =
        keyed.length === 0
          ? []
          : (
              await client.query<SavedMapping>(
                `SELECT id, sheet_name, header_fingerprint, label, column_fields, location_id, employment_type
                   FROM employee_import_mappings
                  WHERE tenant_id = $1
                    AND (sheet_name, header_fingerprint) IN (SELECT * FROM unnest($2::text[], $3::text[]))`,
                [
                  context.tenantId,
                  keyed.map((sheet) => sheet.name),
                  keyed.map((sheet) => sheet.headerFingerprint),
                ],
              )
            ).rows;
      const savedByLayout = new Map(
        savedRows.map((row) => [mappingKey(row.sheet_name, row.header_fingerprint), row]),
      );
      // The fingerprint belongs to the FIRST read (the file's own headers);
      // the re-read below renames them.
      const fingerprintOf = new Map(
        parsed.sheets.map((sheet) => [sheet.name, sheet.headerFingerprint]),
      );
      const savedFor = (sheetName: string): SavedMapping | undefined => {
        const fingerprint = fingerprintOf.get(sheetName);
        return fingerprint ? savedByLayout.get(mappingKey(sheetName, fingerprint)) : undefined;
      };

      // The column overrides of each sheet: the request's own mapping wins
      // over the saved one, column by column.
      const columnFieldsBySheet = new Map<string, Record<string, string>>();
      for (const sheet of parsed.sheets) {
        const merged = {
          ...(savedFor(sheet.name)?.column_fields ?? {}),
          ...(mappings.bySheet?.[sheet.name]?.columnFields ?? {}),
        };
        if (Object.keys(merged).length > 0) columnFieldsBySheet.set(sheet.name, merged);
      }

      // Apply the mappings by RENAMING the header cells to the parser's own
      // canonical names and reading the workbook again: the values are then
      // extracted by the same field readers the default layout uses. A
      // remapped column is genuinely re-read - its values and its
      // sourceColumns included - and there is no second extractor here to
      // drift from the first.
      const effective =
        columnFieldsBySheet.size === 0
          ? parsed
          : parseOnboardingWorkbook(
              sheets.map((sheet) => {
                const parsedSheet = parsed.sheets.find((candidate) => candidate.name === sheet.name);
                const overrides = columnFieldsBySheet.get(sheet.name);
                if (!parsedSheet || !overrides) return sheet;
                // A mapping is for a list of employees. An attendance matrix
                // is never remapped into one: its shape, not its headers, is
                // what says it is attendance.
                if (parsedSheet.kind !== 'EMPLOYEE' && parsedSheet.kind !== 'APPRENTICE') return sheet;
                return remapHeaderRow(sheet, parsedSheet, overrides) ?? sheet;
              }),
            );

      // An attendance workbook is not an employee workbook. Refusing it here,
      // by name of the endpoint that owns it, is better than staging zero rows
      // and telling the operator the file was fine.
      const employeeRows = effective.sheets
        .filter((sheet) => sheet.kind === 'EMPLOYEE' || sheet.kind === 'APPRENTICE')
        .reduce((total, sheet) => total + sheet.rows.length, 0);
      if (employeeRows === 0) {
        const hasAttendance = effective.sheets.some((sheet) => sheet.kind === 'ATTENDANCE');
        throw new BadRequestException(
          hasAttendance
            ? 'the workbook holds no employee rows: attendance sheets belong to POST /v1/attendance/import/xlsx'
            : 'the workbook holds no employee rows',
        );
      }

      // A sheet with data rows must say where its people work: a preview that
      // could never be committed is a lie. Precedence, everywhere a mapping is
      // read: explicit request > saved fingerprint mapping > parser default.
      for (const sheet of effective.sheets) {
        if (sheet.rows.length === 0) continue;
        const mapping = sheetMapping(mappings, sheet.name, savedFor(sheet.name));
        if (!mapping.locationId) {
          throw new BadRequestException(
            `mappings.locationId is required for sheet "${sheet.name}" (${sheet.rows.length} rows): the work location decides the statutory state of every employee on it`,
          );
        }
      }

      const codePolicy = await readEmployeeCodePolicy(client, context.tenantId);
      const autoCodeImport = codePolicy.enabled && codePolicy.applyToImport;
      const existing = await this.existingDirectory(client, context.tenantId);

      const staged: StagedRow[] = [];
      const issues: OnboardingIssue[] = [...effective.issues];
      let rowNumber = 0;
      // Cross-row rules: a code that appears more than once in the file is a
      // decision for a person, not a silent "first one wins".
      const codeCounts = new Map<string, number>();
      for (const sheet of effective.sheets) {
        for (const row of sheet.rows) {
          if (row.employeeCode) codeCounts.set(row.employeeCode, (codeCounts.get(row.employeeCode) ?? 0) + 1);
        }
      }
      const seen = new Set<string>();
      const issueKeys = new Set(issues.map((i) => `${i.code}|${i.sheet}|${i.row}|${i.column}`));
      const firstCreateByUan = new Set<string>();
      const firstCreateByPan = new Set<string>();

      for (const sheet of effective.sheets) {
        for (const row of sheet.rows) {
          rowNumber += 1;
          const mapping = sheetMapping(mappings, sheet.name, savedFor(sheet.name));
          const result = this.stageRow(
            sheet,
            row,
            mapping,
            existing,
            (codeCounts.get(row.employeeCode ?? '') ?? 0) > 1,
            seen,
            autoCodeImport,
          );
          let outRow = result.row;
          const hasParserDuplicateIssue = row.issues.some((iss) => iss.code.startsWith('DUPLICATE_'));
          if (!hasParserDuplicateIssue && outRow.outcome === 'CREATE') {
            // Two distinct employee codes sharing one UAN (or PAN) in the same
            // workbook must not both auto-CREATE — even when names match so the
            // parser's different-names rule stayed silent. Two active employees
            // with one UAN pass payroll and then hard-fail ECR on filing day.
            if (row.uan && firstCreateByUan.has(row.uan)) {
              outRow = { ...outRow, outcome: 'NEEDS_DECISION', reason: 'DUPLICATE_UAN' };
              issues.push({
                severity: 'warning',
                code: 'DUPLICATE_UAN',
                sheet: sheet.name,
                row: row.row,
                column: null,
                field: 'uan',
                message: 'UAN is shared with another employee code in this workbook — held for a decision instead of creating two employees with one UAN.',
              });
            } else if (row.uan) {
              firstCreateByUan.add(row.uan);
            }
            if (row.pan && firstCreateByPan.has(row.pan) && outRow.outcome === 'CREATE') {
              outRow = { ...outRow, outcome: 'NEEDS_DECISION', reason: 'DUPLICATE_PAN_IN_FILE' };
              issues.push({
                severity: 'warning',
                code: 'DUPLICATE_PAN',
                sheet: sheet.name,
                row: row.row,
                column: null,
                field: 'pan',
                message: 'PAN is shared with another employee code in this workbook — held for a decision instead of creating two employees with one PAN.',
              });
            } else if (row.pan && outRow.outcome === 'CREATE') {
              firstCreateByPan.add(row.pan);
            }
          }
          // Surface parser row issues (DATE_AMBIGUOUS, EMAIL_INVALID, etc.)
          // to the operator - labels and descriptions only, no cell values.
          for (const ri of row.issues) {
            const k = `${ri.code}|${ri.sheet}|${ri.row}|${ri.column}`;
            if (!issueKeys.has(k)) { issueKeys.add(k); issues.push(ri); }
          }
          staged.push(outRow);
          if (result.aadhaarIssue) issues.push(result.aadhaarIssue);
        }
      }

      // What was saved and applied, for the response and for the batch.
      const savedMappingsApplied = effective.sheets
        .map((sheet) => ({ sheetName: sheet.name, saved: savedFor(sheet.name) }))
        .filter((entry): entry is { sheetName: string; saved: SavedMapping } => entry.saved !== undefined)
        .map((entry) => ({
          sheetName: entry.sheetName,
          mappingId: entry.saved.id,
          label: entry.saved.label,
        }));

      const created = await client.query<{ id: string }>(
        `INSERT INTO employee_import_batches
           (tenant_id, file_name, file_sha256, mappings, sheet_summary, issues, summary, created_by)
         VALUES ($1, $2, $3, $4::jsonb, $5::jsonb, $6::jsonb, $7::jsonb, $8)
         RETURNING id`,
        [
          context.tenantId,
          options.fileName ?? null,
          fileSha256,
          // The EFFECTIVE mappings actually applied - saved defaults and column
          // overrides included - so the batch says what the preview showed.
          JSON.stringify(effectiveMappings(mappings, effective.sheets, savedFor)),
          JSON.stringify(
            effective.sheets.map((sheet) => {
              const saved = savedFor(sheet.name);
              return {
                name: sheet.name,
                kind: sheet.kind,
                headerRow: sheet.headerRow,
                // The layout's identity, as the FILE had it: this is the key
                // an operator saves a mapping against.
                headerFingerprint: fingerprintOf.get(sheet.name) ?? null,
                columns: sheet.columns.filter((column) => column.field).length,
                rows: sheet.rows.length,
                savedMappingApplied: saved ? { mappingId: saved.id, label: saved.label } : null,
              };
            }),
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
          sheets: effective.sheets.length,
          rows: staged.length,
          counts: countsOf(staged),
        },
      });

      const candidateCodeById = new Map<string, string>();
      for (const [code, emp] of existing.byCode) {
        if (emp?.id) candidateCodeById.set(emp.id, code);
      }
      return {
        importId,
        status: 'PREVIEWED',
        sheets: effective.sheets.map((sheet) => ({
          name: sheet.name,
          kind: sheet.kind,
          headerRow: sheet.headerRow,
          headerFingerprint: fingerprintOf.get(sheet.name) ?? null,
          rows: sheet.rows.length,
        })),
        savedMappingsApplied,
        counts: countsOf(staged),
        issues: issuesForResponse(issues),
        rows: staged.slice(0, ROW_PAGE_LIMIT).map((r) => responseRow(r, candidateCodeById)),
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
    autoCodeImport = false,
  ): { row: StagedRow; aadhaarIssue: OnboardingIssue | null } {
    const base = {
      sheetName: sheet.name,
      sheetRow: row.row,
      employeeCode: row.employeeCode,
      fullName: row.fullName,
    };
    const errors = row.issues.filter((issue) => issue.severity === 'error');
    if (errors.length > 0) {
      const primary = errors.find((e) => e.code === 'BANK_ACCOUNT_IFSC_SWAPPED') ?? errors[0]!;
      return { row: { ...base, outcome: 'REJECT', reason: primary.code, data: {} }, aadhaarIssue: null };
    }
    if (!row.employeeCode) {
      if (autoCodeImport) {
        // Never auto-code a nameless employee.
        if (!row.fullName) {
          return { row: { ...base, outcome: 'REJECT', reason: 'NAME_MISSING', data: {} }, aadhaarIssue: null };
        }
        // Codeless row staged for auto-allocation at commit: keep the same
        // field-level checks and encrypted payload a coded CREATE row gets,
        // but leave `employeeCode` null so commit allocates a fresh code.
        const duplicateId = row.issues.find((issue) => issue.code.startsWith('DUPLICATE_'));
        if (duplicateId) {
          return {
            row: { ...base, outcome: 'NEEDS_DECISION', reason: duplicateId.code, data: {} },
            aadhaarIssue: null,
          };
        }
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
        const data: Record<string, unknown> = {
          employeeCode: null,
          fullName: row.fullName,
          fatherName: row.fatherName,
          dateOfBirth: row.dateOfBirth,
          gender: row.gender,
          dateOfJoining: row.dateOfJoining,
          dateOfExit: row.dateOfExit,
          mobile: row.mobile,
          email: row.email,
          locationId: mapping.locationId,
          employmentType: mapping.employmentType ?? row.employmentTypeHint ?? 'REGULAR',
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
        // A codeless row is never auto-created when an existing employee in
        // this company matches by PAN, UAN or name+DOB+father: that is a
        // human decision (link/skip/create-new), never a duplicate hire.
        if (row.pan && existing.byPan.has(row.pan)) {
          const candidateCode = existing.byPan.get(row.pan)!;
          const candidateId = existing.byCode.get(candidateCode)?.id ?? null;
          return { row: { ...base, outcome: 'NEEDS_DECISION', reason: 'MATCHES_EXISTING_BY_PAN', data: { ...data, candidateEmployeeId: candidateId } }, aadhaarIssue };
        }
        if (row.uan && existing.byUan.has(row.uan)) {
          const candidateCode = existing.byUan.get(row.uan)!;
          const candidateId = existing.byCode.get(candidateCode)?.id ?? null;
          return { row: { ...base, outcome: 'NEEDS_DECISION', reason: 'MATCHES_EXISTING_BY_UAN', data: { ...data, candidateEmployeeId: candidateId } }, aadhaarIssue };
        }
        const near = nearMatchKey(row.fullName, row.dateOfBirth, row.fatherName);
        if (near && existing.byNearMatch.has(near)) {
          const candidateCode = existing.byNearMatch.get(near)!;
          const candidateId = existing.byCode.get(candidateCode)?.id ?? null;
          return { row: { ...base, outcome: 'NEEDS_DECISION', reason: 'NEAR_MATCH_NAME_DOB_FATHER', data: { ...data, candidateEmployeeId: candidateId } }, aadhaarIssue };
        }
        return {
          row: {
            ...base,
            outcome: 'CREATE',
            reason: 'AUTO_CODE_ON_COMMIT',
            employeeCode: null,
            data: { ...data, employeeCode: null },
          },
          aadhaarIssue,
        };
      }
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
    const employmentType = mapping.employmentType ?? row.employmentTypeHint ?? 'REGULAR';
    // Full staged payload (identifiers encrypted, never clear text) built on
    // demand so NEEDS_DECISION duplicate-identifier rows carry complete data:
    // without it, LINK_TO_EXISTING failed with ROW_DATA_INCOMPLETE_CANNOT_APPLY
    // and operators could only SKIP a UAN-sharing row, never link it.
    const buildPayloadData = (aadhaar?: { last4: string | null; hmac: string | null }): Record<string, unknown> => ({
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
      aadhaarLast4: aadhaar ? aadhaar.last4 : (row.aadhaar ? scanAadhaar(row.aadhaar).last4 : null),
      aadhaarHmac: aadhaar ? aadhaar.hmac : (row.aadhaar ? scanAadhaar(row.aadhaar).hmac : null),
      apprentice: {
        contractNumber: row.contractNumber,
        studentId: row.studentId,
        stipendPaise: row.stipendPaise,
      },
    });

    // A UAN, PF account or ESIC number shared by two rows with different
    // names is a decision, never a merge (the parser reported it on both).
    const duplicateIdentifier = row.issues.find((issue) =>
      issue.code.startsWith('DUPLICATE_'),
    );
    if (duplicateIdentifier) {
      const data = buildPayloadData();
      const candCode =
        (row.uan && existing.byUan.get(row.uan)) ||
        (row.pan && existing.byPan.get(row.pan)) ||
        null;
      const candidateEmployeeId = candCode ? existing.byCode.get(candCode)?.id ?? null : null;
      return {
        row: { ...base, outcome: 'NEEDS_DECISION', reason: duplicateIdentifier.code, data: { ...data, candidateEmployeeId } },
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

    const data: Record<string, unknown> = buildPayloadData({ last4: aadhaarLast4, hmac: aadhaarHmac });

    const before = existing.byCode.get(row.employeeCode);
    if (!before) {
      // No code match. A PAN, a UAN, or the name + date of birth + father's
      // name may still point at somebody already here: that is a decision for
      // a person, never an automatic merge and never a second employee.
      if (row.pan && existing.byPan.has(row.pan)) {
        const candidateCode = existing.byPan.get(row.pan)!;
        const candidateId = existing.byCode.get(candidateCode)?.id ?? null;
        return { row: { ...base, outcome: 'NEEDS_DECISION', reason: 'MATCHES_EXISTING_BY_PAN', data: { ...data, candidateEmployeeId: candidateId } }, aadhaarIssue };
      }
      if (row.uan && existing.byUan.has(row.uan)) {
        const candidateCode = existing.byUan.get(row.uan)!;
        const candidateId = existing.byCode.get(candidateCode)?.id ?? null;
        return { row: { ...base, outcome: 'NEEDS_DECISION', reason: 'MATCHES_EXISTING_BY_UAN', data: { ...data, candidateEmployeeId: candidateId } }, aadhaarIssue };
      }
      const near = nearMatchKey(row.fullName, row.dateOfBirth, row.fatherName);
      if (near && existing.byNearMatch.has(near)) {
        const candidateCode = existing.byNearMatch.get(near)!;
        const candidateId = existing.byCode.get(candidateCode)?.id ?? null;
        return { row: { ...base, outcome: 'NEEDS_DECISION', reason: 'NEAR_MATCH_NAME_DOB_FATHER', data: { ...data, candidateEmployeeId: candidateId } }, aadhaarIssue };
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
          data: { ...data, candidateEmployeeId: before.id },
        },
        aadhaarIssue,
      };
    }
    if (Object.keys(fill).length > 0) {
      return { row: { ...base, outcome: 'UPDATE', reason: null, data: { ...data, fill, candidateEmployeeId: before.id } }, aadhaarIssue };
    }
    return { row: { ...base, outcome: 'UNCHANGED', reason: null, data: { ...data, candidateEmployeeId: before.id } }, aadhaarIssue };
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
        `SELECT sheet_name, sheet_row, outcome, reason, employee_code, full_name, employee_id, data
           FROM employee_import_rows
          WHERE tenant_id = $1 AND batch_id = $2
          ORDER BY sheet_name, sheet_row
          LIMIT $3`,
        [context.tenantId, importId, ROW_PAGE_LIMIT],
      );
      const candidateIds = new Set<string>();
      for (const r of rows.rows) {
        const cid = (r as any).data?.candidateEmployeeId;
        if (typeof cid === 'string' && cid.length > 0) candidateIds.add(cid);
      }
      const candidateCodeById = new Map<string, string>();
      if (candidateIds.size > 0) {
        const candRes = await client.query<{ id: string; employee_code: string }>(
          `SELECT id, employee_code FROM employees WHERE tenant_id = $1 AND id = ANY($2::uuid[])`,
          [context.tenantId, Array.from(candidateIds)],
        );
        for (const c of candRes.rows) candidateCodeById.set(c.id, c.employee_code);
      }
      return {
        ...shapeBatch(batch.rows[0]),
        rows: rows.rows.map((r) => responseRowDb(r as any, candidateCodeById)),
      };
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
        reason: string | null;
        employee_code: string | null;
        data: any;
        employee_id: string | null;
      }>(
        `SELECT sheet_name, sheet_row, outcome, reason, employee_code, data, employee_id
           FROM employee_import_rows
          WHERE tenant_id = $1 AND batch_id = $2
          ORDER BY sheet_name, sheet_row`,
        [context.tenantId, importId],
      );

      // Write-time batch guard (O(N) once per commit, under the same per-tenant
      // advisory lock used by EmployeesService.create/patch): even if another
      // employee was created after preview/resolve, commit must never create
      // two employees sharing a UAN or PAN.
      {
        await client.query(`SELECT pg_advisory_xact_lock(hashtextextended($1, 0))`, [`uan-pan:${context.tenantId}`]);
        const createOnly = rows.rows.filter((r) => r.outcome === 'CREATE');
        if (createOnly.some((r) => r.data?.uan || r.data?.pan)) {
          const uanSeen = new Set<string>();
          const panSeen = new Set<string>();
          for (const r of createOnly) {
            const uan = r.data?.uan ? decryptIdentifierSafe(r.data.uan) : null;
            const pan = r.data?.pan ? decryptIdentifierSafe(r.data.pan) : null;
            if (uan) {
              if (uanSeen.has(uan)) {
                throw new BadRequestException({ statusCode: 400, code: 'DUPLICATE_UAN_CANNOT_CREATE_TWO_MEMBERS', message: 'Two CREATE rows in this batch share the same UAN.' });
              }
              uanSeen.add(uan);
            }
            if (pan) {
              if (panSeen.has(pan)) {
                throw new BadRequestException({ statusCode: 400, code: 'DUPLICATE_PAN_CANNOT_CREATE_TWO_MEMBERS', message: 'Two CREATE rows in this batch share the same PAN.' });
              }
              panSeen.add(pan);
            }
          }
          const directory = await this.existingDirectory(client, context.tenantId);
          for (const itemUan of uanSeen) {
            if (directory.byUan.has(itemUan)) {
              throw new BadRequestException({ statusCode: 400, code: 'DUPLICATE_UAN_CANNOT_CREATE_TWO_MEMBERS', message: 'UAN in this batch is already used by an employee of this tenant.' });
            }
          }
          for (const itemPan of panSeen) {
            if (directory.byPan.has(itemPan)) {
              throw new BadRequestException({ statusCode: 400, code: 'DUPLICATE_PAN_CANNOT_CREATE_TWO_MEMBERS', message: 'PAN in this batch is already used by an employee of this tenant.' });
            }
          }
        }
      }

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
              { source: 'IMPORT' },
            )) as { id: string; employeeCode?: string | null; employee_code?: string | null };
            summary.created += 1;
            const savedCode =
              created.employeeCode ??
              created.employee_code ??
              row.employee_code ??
              null;
            await client.query(
              `UPDATE employee_import_rows SET employee_id = $4, employee_code = $5
                WHERE tenant_id = $1 AND batch_id = $2 AND sheet_name = $3 AND sheet_row = $6`,
              [context.tenantId, importId, row.sheet_name, created.id, savedCode, row.sheet_row],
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
            let employeeId: string | null = null;
            let patch: Record<string, unknown> = row.data.fill ?? {};
            if (row.employee_id && row.reason === 'RESOLVED_LINK_BY_OPERATOR') {
              const verified = await client.query<{
                id: string;
                father_name: string | null;
                mobile: string | null;
                email: string | null;
                date_of_birth: string | null;
              }>(
                `SELECT id, father_name, mobile, email, date_of_birth::text AS date_of_birth
                   FROM employees WHERE tenant_id = $1 AND id = $2`,
                [context.tenantId, row.employee_id],
              );
              employeeId = verified.rows[0]?.id ?? null;
              if (!employeeId) throw new ValidationError('employee not found');
              const target = verified.rows[0]!;
              patch = {};
              const consider = (field: string, incoming: unknown, stored: unknown) => {
                if (incoming === null || incoming === undefined || incoming === '') return;
                const storedText = stored === null || stored === undefined ? '' : String(stored);
                if (storedText === '') patch[field] = incoming;
              };
              consider('fatherName', row.data.fatherName, target.father_name);
              consider('mobile', row.data.mobile, target.mobile);
              consider('email', row.data.email, target.email);
              consider('dateOfBirth', row.data.dateOfBirth, target.date_of_birth);
            } else {
              employeeId = await this.findEmployeeId(client, context.tenantId, row.employee_code);
              if (!employeeId) throw new ValidationError('employee not found');
            }
            await this.employees.patch(context.tenantId, employeeId, patch, client);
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

  async resolveDecisions(context: TenantContext, importId: string, body: unknown): Promise<unknown> {
    requireUuid(importId, 'import id');
    const raw = (body ?? {}) as { decisions?: unknown };
    if (!Array.isArray(raw.decisions) || raw.decisions.length < 1 || raw.decisions.length > 500) {
      throw new BadRequestException('decisions must be an array of 1..500 items');
    }
    const decisions: Array<{ sheet: string; row: number; action: string; employeeId: string | null }> = [];
    for (const item of raw.decisions) {
      if (!item || typeof item !== 'object') throw new BadRequestException('invalid decision');
      const d = item as Record<string, unknown>;
      const sheet = d.sheet;
      const row = d.row;
      const action = d.action;
      if (typeof sheet !== 'string' || sheet.trim() === '') throw new BadRequestException('sheet is required');
      if (!Number.isInteger(row) || (row as number) < 1) throw new BadRequestException('row must be a positive integer');
      if (action !== 'CREATE_NEW' && action !== 'LINK_TO_EXISTING' && action !== 'SKIP') {
        throw new BadRequestException('invalid action');
      }
      let employeeId: string | null = null;
      if (action === 'LINK_TO_EXISTING') {
        if (typeof d.employeeId !== 'string' || !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(d.employeeId)) {
          throw new BadRequestException('employeeId is required for LINK_TO_EXISTING');
        }
        employeeId = d.employeeId;
      } else if (d.employeeId !== undefined && d.employeeId !== null) {
        throw new BadRequestException('employeeId is only allowed for LINK_TO_EXISTING');
      }
      decisions.push({ sheet, row: row as number, action, employeeId });
    }
    const seen = new Set<string>();
    for (const d of decisions) {
      const key = `${d.sheet}\\u0000${d.row}`;
      if (seen.has(key)) throw new BadRequestException('duplicate (sheet, row) in decisions');
      seen.add(key);
    }

    return this.db.withTenant(context.tenantId, async (client) => {
      const locked = await client.query<{ id: string; status: string; source: string; summary: any }>(
        `SELECT id, status, source, summary FROM employee_import_batches
          WHERE tenant_id = $1 AND id = $2 FOR UPDATE`,
        [context.tenantId, importId],
      );
      if (locked.rows.length === 0) throw new NotFoundException('import not found');
      const batch = locked.rows[0]!;
      if (batch.source !== 'ONBOARDING_WORKBOOK') throw new NotFoundException('import not found');
      if (batch.status === 'COMMITTED') {
        throw new ConflictException('import is already committed; decisions cannot change a committed batch');
      }
      if (batch.status !== 'PREVIEWED') {
        throw new BadRequestException('import is not in PREVIEWED state');
      }

      const sheets = decisions.map((d) => d.sheet);
      const rowNumbers = decisions.map((d) => d.row);
      const targetRes = await client.query<{
        sheet_name: string;
        sheet_row: number;
        outcome: string;
        data: any;
      }>(
        `SELECT sheet_name, sheet_row, outcome, data
           FROM employee_import_rows
          WHERE tenant_id = $1 AND batch_id = $2
            AND (sheet_name, sheet_row) IN (SELECT * FROM unnest($3::text[], $4::int[]))`,
        [context.tenantId, importId, sheets, rowNumbers],
      );
      const rowByKey = new Map(targetRes.rows.map((r) => [`${r.sheet_name}\\u0000${r.sheet_row}`, r]));
      for (const d of decisions) {
        const r = rowByKey.get(`${d.sheet}\\u0000${d.row}`);
        if (!r) throw new BadRequestException('decision row does not exist');
        if (r.outcome !== 'NEEDS_DECISION') throw new BadRequestException('decision row is not NEEDS_DECISION');
      }
      for (const d of decisions) {
        if (d.action === 'CREATE_NEW' || d.action === 'LINK_TO_EXISTING') {
          const r = rowByKey.get(`${d.sheet}\\u0000${d.row}`)!;
          const data = r.data ?? {};
          if (!data || typeof data !== 'object' || Object.keys(data).length === 0) {
            throw new BadRequestException('ROW_DATA_INCOMPLETE_CANNOT_APPLY');
          }
          if (!data.employeeCode || !data.fullName) {
            throw new BadRequestException('ROW_DATA_INCOMPLETE_CANNOT_APPLY');
          }
        }
      }
      const linkTargets = [...new Set(decisions.filter((d) => d.action === 'LINK_TO_EXISTING').map((d) => d.employeeId!))];
      if (linkTargets.length > 0) {
        const targetCheck = await client.query<{ id: string }>(
          `SELECT id FROM employees WHERE tenant_id = $1 AND id = ANY($2::uuid[])`,
          [context.tenantId, linkTargets],
        );
        const found = new Set(targetCheck.rows.map((r) => r.id));
        for (const d of decisions) {
          if (d.action === 'LINK_TO_EXISTING' && !found.has(d.employeeId!)) {
            throw new BadRequestException('TARGET_EMPLOYEE_NOT_FOUND');
          }
        }
      }

      // Never let resolve produce two final CREATE rows carrying one UAN:
      // that would defer the collision to ECR export day instead of fixing it.
      if (decisions.some((d) => d.action === 'CREATE_NEW')) {
        const createNewKeys = new Set(
          decisions.filter((d) => d.action === 'CREATE_NEW').map((d) => d.sheet + '\u0000' + d.row),
        );
        const batchAll = await client.query<{ sheet_name: string; sheet_row: number; outcome: string; data: any }>(
          'SELECT sheet_name, sheet_row, outcome, data FROM employee_import_rows WHERE tenant_id = $1 AND batch_id = $2',
          [context.tenantId, importId],
        );
        const uanUse = new Map<string, number>();
        for (const br of batchAll.rows) {
          const key = br.sheet_name + '\u0000' + br.sheet_row;
          const isCreateAfter = createNewKeys.has(key) || br.outcome === 'CREATE';
          if (!isCreateAfter) continue;
          const uan = br.data?.uan ? decryptIdentifierSafe(br.data.uan) : null;
          if (uan) uanUse.set(uan, (uanUse.get(uan) ?? 0) + 1);
        }
        if ([...uanUse.values()].some((n) => n > 1)) {
          throw new BadRequestException({
            statusCode: 400,
            code: 'DUPLICATE_UAN_CANNOT_CREATE_TWO_MEMBERS',
            message: 'Two rows resolved to create would share the same UAN — link or skip one of them instead.',
          });
        }
      }

      let createNew = 0;
      let linked = 0;
      let skipped = 0;
      for (const d of decisions) {
        if (d.action === 'SKIP') {
          skipped += 1;
          await client.query(
            `UPDATE employee_import_rows
                SET outcome = 'REJECT', reason = 'OPERATOR_SKIPPED', employee_id = NULL
              WHERE tenant_id = $1 AND batch_id = $2 AND sheet_name = $3 AND sheet_row = $4`,
            [context.tenantId, importId, d.sheet, d.row],
          );
        } else if (d.action === 'CREATE_NEW') {
          createNew += 1;
          await client.query(
            `UPDATE employee_import_rows
                SET outcome = 'CREATE', reason = 'RESOLVED_CREATE_NEW_BY_OPERATOR', employee_id = NULL
              WHERE tenant_id = $1 AND batch_id = $2 AND sheet_name = $3 AND sheet_row = $4`,
            [context.tenantId, importId, d.sheet, d.row],
          );
        } else if (d.action === 'LINK_TO_EXISTING') {
          linked += 1;
          await client.query(
            `UPDATE employee_import_rows
                SET outcome = 'UPDATE', reason = 'RESOLVED_LINK_BY_OPERATOR', employee_id = $5
              WHERE tenant_id = $1 AND batch_id = $2 AND sheet_name = $3 AND sheet_row = $4`,
            [context.tenantId, importId, d.sheet, d.row, d.employeeId],
          );
        }
      }

      // Post-resolution validation across ALL final CREATE rows of this batch:
      // 1) no two final CREATE rows share a UAN or PAN;
      // 2) no final CREATE row carries a UAN or PAN that already belongs to an
      //    existing employee of this tenant.
      // Any throw rolls back the row updates above inside this transaction.
      {
        const createRows = await client.query<{ data: any }>(
          `SELECT data FROM employee_import_rows
            WHERE tenant_id = $1 AND batch_id = $2 AND outcome = 'CREATE'`,
          [context.tenantId, importId],
        );
        const panUse = new Map<string, number>();
        const items: Array<{ uan: string | null; pan: string | null }> = [];
        for (const cr of createRows.rows) {
          const uan = cr.data?.uan ? decryptIdentifierSafe(cr.data.uan) : null;
          const pan = cr.data?.pan ? decryptIdentifierSafe(cr.data.pan) : null;
          items.push({ uan, pan });
          if (pan) panUse.set(pan, (panUse.get(pan) ?? 0) + 1);
        }
        if ([...panUse.values()].some((n) => n > 1)) {
          throw new BadRequestException({
            statusCode: 400,
            code: 'DUPLICATE_PAN_CANNOT_CREATE_TWO_MEMBERS',
            message: 'Two rows resolved to create would share the same PAN — link or skip one of them instead.',
          });
        }
        if (items.some((x) => x.uan || x.pan)) {
          const directory = await this.existingDirectory(client, context.tenantId);
          for (const item of items) {
            if (item.uan && directory.byUan.has(item.uan)) {
              throw new BadRequestException({
                statusCode: 400,
                code: 'DUPLICATE_UAN_CANNOT_CREATE_TWO_MEMBERS',
                message: 'UAN is already used by an employee of this tenant — link to that employee or skip this row instead of creating two members with one UAN.',
              });
            }
            if (item.pan && directory.byPan.has(item.pan)) {
              throw new BadRequestException({
                statusCode: 400,
                code: 'DUPLICATE_PAN_CANNOT_CREATE_TWO_MEMBERS',
                message: 'PAN is already used by an employee of this tenant — link to that employee or skip this row instead of creating two employees with one PAN.',
              });
            }
          }
        }
      }

      const allRows = await client.query<{ outcome: string }>(
        `SELECT outcome FROM employee_import_rows WHERE tenant_id = $1 AND batch_id = $2`,
        [context.tenantId, importId],
      );
      const counts = { create: 0, update: 0, unchanged: 0, needsDecision: 0, rejected: 0 };
      for (const r of allRows.rows) {
        if (r.outcome === 'CREATE') counts.create += 1;
        else if (r.outcome === 'UPDATE') counts.update += 1;
        else if (r.outcome === 'UNCHANGED') counts.unchanged += 1;
        else if (r.outcome === 'NEEDS_DECISION') counts.needsDecision += 1;
        else counts.rejected += 1;
      }
      await client.query(
        `UPDATE employee_import_batches SET summary = $3::jsonb WHERE tenant_id = $1 AND id = $2`,
        [context.tenantId, importId, JSON.stringify(counts)],
      );

      await writeAuditLog(client, {
        tenantId: context.tenantId,
        actorId: context.userId,
        action: 'employee_import.resolved',
        entity: 'employee_import',
        entityId: importId,
        after: { importId, decidedCount: decisions.length, createNew, linked, skipped },
      });

      const finalRes = await client.query<{
        sheet_name: string;
        sheet_row: number;
        outcome: string;
        reason: string | null;
        employee_code: string | null;
        full_name: string | null;
        employee_id: string | null;
        data: any;
      }>(
        `SELECT sheet_name, sheet_row, outcome, reason, employee_code, full_name, employee_id, data
           FROM employee_import_rows
          WHERE tenant_id = $1 AND batch_id = $2
          ORDER BY sheet_name, sheet_row
          LIMIT $3`,
        [context.tenantId, importId, ROW_PAGE_LIMIT],
      );
      const candIds = new Set<string>();
      for (const r of finalRes.rows) {
        const cid = r.data?.candidateEmployeeId;
        if (typeof cid === 'string' && cid.length > 0) candIds.add(cid);
      }
      const codeById = new Map<string, string>();
      if (candIds.size > 0) {
        const candRes = await client.query<{ id: string; employee_code: string }>(
          `SELECT id, employee_code FROM employees WHERE tenant_id = $1 AND id = ANY($2::uuid[])`,
          [context.tenantId, Array.from(candIds)],
        );
        for (const c of candRes.rows) codeById.set(c.id, c.employee_code);
      }
      const rowsOut = finalRes.rows.map((r) => responseRowDb(r, codeById));
      return { importId, counts, resolvedCount: decisions.length, rows: rowsOut };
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
  // saved header mappings
  // ------------------------------------------------------------------

  /** This tenant's saved mappings, most recently saved first (RLS-scoped). */
  async listMappings(context: TenantContext): Promise<unknown> {
    return this.db.withTenant(context.tenantId, async (client) => {
      const rows = await client.query<SavedMappingDb>(
        `SELECT id, sheet_name, header_fingerprint, label, column_fields, location_id, employment_type,
                created_by, created_at, updated_at
           FROM employee_import_mappings
          WHERE tenant_id = $1
          ORDER BY updated_at DESC, sheet_name, header_fingerprint`,
        [context.tenantId],
      );
      return { items: rows.rows.map(shapeMapping) };
    });
  }

  /**
   * Save a mapping for one sheet layout, or replace the one already saved for
   * it: `(tenant_id, sheet_name, header_fingerprint)` is the identity, so
   * there is one mapping per layout and no delete.
   */
  async saveMapping(context: TenantContext, body: unknown): Promise<unknown> {
    const input = readMappingInput(body);
    return this.db.withTenant(context.tenantId, async (client) => {
      // A location is only accepted when it is THIS tenant's own: the read is
      // RLS-scoped, so another tenant's location answers "not found".
      if (input.locationId) {
        const location = await client.query<{ id: string }>(
          `SELECT id FROM work_locations WHERE tenant_id = $1 AND id = $2`,
          [context.tenantId, input.locationId],
        );
        if (location.rows.length === 0) throw new NotFoundException('work location not found');
      }

      const saved = await client.query<SavedMappingDb>(
        `INSERT INTO employee_import_mappings
           (tenant_id, header_fingerprint, label, sheet_name, column_fields, location_id, employment_type, created_by)
         VALUES ($1, $2, $3, $4, $5::jsonb, $6, $7, $8)
         ON CONFLICT (tenant_id, sheet_name, header_fingerprint) DO UPDATE
            SET label = EXCLUDED.label,
                column_fields = EXCLUDED.column_fields,
                location_id = EXCLUDED.location_id,
                employment_type = EXCLUDED.employment_type,
                updated_at = now()
         RETURNING id, sheet_name, header_fingerprint, label, column_fields, location_id, employment_type,
                   created_by, created_at, updated_at`,
        [
          context.tenantId,
          input.headerFingerprint,
          input.label,
          input.sheetName,
          JSON.stringify(input.columnFields),
          input.locationId,
          input.employmentType,
          context.userId,
        ],
      );
      const row = saved.rows[0]!;

      // The audit row names the mapping, the layout and how many columns it
      // overrides - never a cell value and never an employee name.
      await writeAuditLog(client, {
        tenantId: context.tenantId,
        actorId: context.userId,
        action: 'employee_import_mapping.saved',
        entity: 'employee_import_mapping',
        entityId: row.id,
        after: {
          mappingId: row.id,
          sheetName: row.sheet_name,
          headerFingerprint: row.header_fingerprint,
          overriddenFields: Object.keys(row.column_fields).length,
        },
      });

      return shapeMapping(row);
    });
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
      const batch = await client.query(`SELECT id, issues FROM employee_import_batches WHERE tenant_id = $1 AND id = $2`, [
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

      const codesByRow = new Map<string, string[]>();
      const batchIssues = Array.isArray((batch.rows[0] as any).issues) ? (batch.rows[0] as any).issues : [];
      for (const iss of batchIssues) {
        if (iss && typeof iss.code === 'string' && typeof iss.sheet === 'string' && typeof iss.row === 'number') {
          const k = `${iss.sheet}\u0000${iss.row}`;
          const arr = codesByRow.get(k) ?? [];
          if (!arr.includes(iss.code)) arr.push(iss.code);
          codesByRow.set(k, arr);
        }
      }
      const header = ['Sheet', 'Row', 'Employee code', 'Name', 'Outcome', 'Reason', 'Employee id', 'Issues'];
      const body = rows.rows.map((row) => [
        safeCell(row.sheet_name),
        row.sheet_row,
        safeCell(row.employee_code),
        safeCell(row.full_name),
        row.outcome,
        safeCell(row.reason),
        row.employee_id ?? '',
        safeCell((codesByRow.get(`${row.sheet_name}\u0000${row.sheet_row}`) ?? []).join(', ')),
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

  /**
   * The Employee Master 23-column template (original 22 columns plus Email) as
   * a real .xlsx workbook: sheet 1 is a clean blank template with ONLY the
   * exact 23 headers (no sample rows); sheet 2 documents each column's chosen
   * required/optional state. Legacy 22-header workbooks remain readable.
   */
  async masterTemplateWorkbook(requiredFieldsInput?: unknown): Promise<{ filename: string; content: Buffer }> {
    const requiredKeys = new Set(parseRequiredMasterKeys(requiredFieldsInput));
    const mainRows: Array<Array<string | null>> = [
      MASTER_TEMPLATE_COLUMNS.map((c) => c.header),
    ];
    const guideRows: Array<Array<string | null>> = [
      ['Column', 'Header in Excel (exact)', 'Setting', 'Format', 'Example', 'Notes'],
      ...MASTER_TEMPLATE_COLUMNS.map((c) => [
        `${c.colLetter}: ${c.header.trim()}`,
        c.header,
        requiredKeys.has(c.key) ? 'required' : 'optional',
        c.format,
        c.example || '(blank)',
        c.note,
      ]),
    ];
    const content = await writeXlsxFile([
      { sheet: 'Employee Master', data: mainRows },
      { sheet: 'Column Guide', data: guideRows },
    ]).toBuffer();
    return { filename: 'employee-master-template.xlsx', content: content as Buffer };
  }

  /**
   * Import an .xlsx in the Employee Master format directly through
   * EmployeesService.create (so PAN/UAN/ESIC/PF/Aadhaar are encrypted and every
   * master rule is the manual form's own rule). The caller's requiredFields
   * selection decides which non-key columns each row must carry; rows missing
   * a required value are reported and never written. Existing employee codes
   * are skipped idempotently (re-importing never duplicates people).
   */
  async importMasterWorkbook(
    context: TenantContext,
    workbook: Buffer,
    options: {
      requiredFields?: unknown;
      locationId?: string;
      relaxMissingColumns?: boolean;
      defaultDoj?: string;
    },
  ): Promise<unknown> {
    if (!Buffer.isBuffer(workbook) || workbook.length === 0) {
      throw new BadRequestException('an .xlsx workbook body is required');
    }
    if (workbook.length > MAX_WORKBOOK_BYTES) {
      throw new BadRequestException('the workbook is larger than 20 MB');
    }
    const requiredKeys = parseRequiredMasterKeys(options.requiredFields);
    const requestedLocation = options.locationId ? String(options.locationId).trim() : '';
    if (requestedLocation) requireUuid(requestedLocation, 'locationId');
    const relaxMissingColumns = options.relaxMissingColumns === true;
    let defaultDoj: string | null = null;
    if (typeof options.defaultDoj === 'string' && options.defaultDoj.trim().length > 0) {
      const parsedDefault = parseSpreadsheetDate(options.defaultDoj.trim(), { order: 'DAY_FIRST' });
      if (!parsedDefault.value) {
        throw new BadRequestException('defaultDoj must be a valid YYYY-MM-DD date');
      }
      defaultDoj = parsedDefault.value;
    }

    let workbookSheets: WorkbookSheet[];
    try {
      workbookSheets = await readWorkbook(workbook);
    } catch (error) {
      throw new BadRequestException(
        `the workbook could not be read: ${error instanceof Error ? error.message : String(error)}`,
      );
    }

    const candidates: Array<{
      sheetName: string;
      rowNumber: number;
      values: Record<string, string | null>;
      formatErrors: string[];
      invalidKeys: string[];
      /** Required keys effective for this sheet (per-sheet auto-relax applied). */
      requiredKeys: string[];
    }> = [];
    const inFileKeys = new Set<string>();
    const skippedSheets: string[] = [];
    const unmappedSet = new Set<string>();
    const sheetsUsed: string[] = [];
    const headerRows: Array<{ sheet: string; rowNumber: number }> = [];
    /** Per used sheet: the auto-relaxed keys and the still-required keys. */
    const sheetRelaxed = new Map<string, Set<string>>();
    const enforcedKeys = new Set<string>();
    let skippedInstructionOrBlankRows = 0;
    let skippedFooterRows = 0;
    let primarySheetStats: {
      sheetName: string;
      rowNumber: number;
      matchedCount: number;
      skippedInstruction: number;
    } | null = null;

    // Hidden and veryHidden tabs hold drafts, staging or retired staff, never
    // live onboarding rows. They are reported as skipped, never read.
    const visibleSheets: WorkbookSheet[] = [];
    for (const sheet of workbookSheets) {
      if (sheet.state === 'hidden' || sheet.state === 'veryHidden') {
        skippedSheets.push(sheet.name);
        continue;
      }
      visibleSheets.push(sheet);
    }

    // Help / sample tabs ("Instructions", "Sample", "Guide"...) are skipped
    // only when at least one OTHER non-help sheet carries a Master header, so
    // a workbook whose sole data tab happens to be named "Sample" still works.
    const headersBySheet = new Map<WorkbookSheet, ReturnType<typeof findMasterHeaderRow>>();
    for (const sheet of visibleSheets) {
      headersBySheet.set(sheet, isHelpOrSampleSheetName(sheet.name) ? null : findMasterHeaderRow(sheet));
    }
    const hasRealDataHeader = [...headersBySheet.values()].some((found) => found !== null);

    for (const sheet of visibleSheets) {
      const found = findMasterHeaderRow(sheet);
      if (isHelpOrSampleSheetName(sheet.name) && hasRealDataHeader) {
        skippedSheets.push(sheet.name);
        continue;
      }
      if (!found) {
        if (sheet.rows.some((r) => r.some((c) => c.text && c.text.trim().length > 0))) {
          skippedSheets.push(sheet.name);
        }
        continue;
      }
      const sheetRelaxedKeys = new Set(
        relaxMissingColumns
          ? requiredKeys.filter(
              (k) => k !== 'employeeCode' && k !== 'fullName' && !found.plan.keysFound.has(k),
            )
          : [],
      );
      sheetRelaxed.set(sheet.name, sheetRelaxedKeys);
      const sheetEffectiveRequired = requiredKeys.filter((k) => !sheetRelaxedKeys.has(k));
      for (const k of sheetEffectiveRequired) enforcedKeys.add(k);

      sheetsUsed.push(sheet.name);
      headerRows.push({ sheet: sheet.name, rowNumber: found.rowNumber });
      for (const h of found.plan.unmappedHeaders) {
        const label = String(h ?? '').trim();
        if (label) unmappedSet.add(label);
      }
      for (const k of found.plan.keysFound) inFileKeys.add(k);
      const headerRow = sheet.rows[found.rowNumber - 1] ?? [];
      const headerSignature = headerRow.map((c) => normalizeHeader(c.raw)).join('|');
      let sheetInstructionCount = 0;
      for (let rowNumber = found.rowNumber + 1; rowNumber <= sheet.rows.length; rowNumber++) {
        const cells = sheet.rows[rowNumber - 1];
        if (!cells || cells.length === 0) continue;
        const kind = classifyMasterRowKind(cells, found.plan, { headerSignature });
        if (kind === 'empty' || kind === 'header-repeat') continue;
        if (kind === 'instruction') {
          skippedInstructionOrBlankRows++;
          sheetInstructionCount++;
          continue;
        }
        if (kind === 'footer') {
          skippedFooterRows++;
          continue;
        }
        const extracted = extractMasterRow(cells, found.plan);
        candidates.push({
          sheetName: sheet.name,
          rowNumber,
          values: extracted.values,
          formatErrors: extracted.formatErrors,
          invalidKeys: extracted.invalidKeys,
          requiredKeys: sheetEffectiveRequired,
        });
      }
      if (!primarySheetStats) {
        primarySheetStats = {
          sheetName: sheet.name,
          rowNumber: found.rowNumber,
          matchedCount: found.plan.keysFound.size,
          skippedInstruction: sheetInstructionCount,
        };
      }
    }

    if (!primarySheetStats) {
      const sheetList = workbookSheets.length > 0 ? workbookSheets.map((s) => s.name).join(', ') : '(none)';
      const skippedNote =
        skippedSheets.length > 0
          ? ` Skipped sheets: ${skippedSheets.join(', ')} (hidden, help/sample, or without matching employee headers).`
          : '';
      throw new BadRequestException(
        `Could not find Employee Code and Employee Name header columns in any sheet (sheets found: ${sheetList}). Supported labels include "Emp Code"/"Employee ID" and "Emp Name"/"Employee Name"/"Employee's Name".${skippedNote}`,
      );
    }

    if (candidates.length === 0) {
      const instr = primarySheetStats.skippedInstruction;
      const instrWord = instr === 1 ? 'instruction row' : 'instruction rows';
      throw new BadRequestException(
        `Found ${primarySheetStats.matchedCount} matching employee columns on sheet "${primarySheetStats.sheetName}" at header row ${primarySheetStats.rowNumber}, but no employee data rows were filled in (skipped ${instr} ${instrWord}). Please fill employee details below the header row and upload again — you can upload this format directly once rows are added.`,
      );
    }

    const { locations, existingCodes } = await this.db.withTenant(context.tenantId, async (client) => {
      const locRows = await client.query<{ id: string; state_code: string | null }>(
        `SELECT id, state_code FROM work_locations WHERE tenant_id = $1 ORDER BY created_at`,
        [context.tenantId],
      );
      const codeRows = await client.query<{ employee_code: string }>(
        `SELECT employee_code FROM employees WHERE tenant_id = $1`,
        [context.tenantId],
      );
      return {
        locations: locRows.rows,
        existingCodes: new Set(codeRows.rows.map((r) => r.employee_code)),
      };
    });

    if (requestedLocation && !locations.some((l) => l.id === requestedLocation)) {
      throw new BadRequestException('locationId is not a work location in this company');
    }
    const firstLocationId = locations[0]?.id ?? '';
    if (!firstLocationId && !requestedLocation) {
      throw new BadRequestException(
        'no work location exists in this company yet — select a default work location or create one first',
      );
    }
    const locByState = new Map<string, string>();
    for (const l of locations) {
      const sc = String(l.state_code ?? '').toUpperCase();
      if (sc && !locByState.has(sc)) locByState.set(sc, l.id);
    }

    // Auto-relax is decided PER SHEET: a required column missing from one
    // branch's headers (e.g. Email on Branch Data) is relaxed for rows from
    // that sheet only, while rows on a sheet that DOES carry the column keep
    // its required check.
    const autoRelaxedSet = new Set<string>();
    for (const relaxed of sheetRelaxed.values()) {
      for (const k of relaxed) autoRelaxedSet.add(k);
    }
    const autoRelaxedKeys = MASTER_TEMPLATE_COLUMNS.map((c) => c.key).filter((k) => autoRelaxedSet.has(k));
    const autoRelaxedColumns = MASTER_TEMPLATE_COLUMNS
      .filter((c) => autoRelaxedKeys.includes(c.key))
      .map((c) => c.label);

    const seenCodes = new Set<string>();
    const errors: Array<{ row: number; message: string }> = [];
    const warnings: string[] = [];
    for (const spec of MASTER_TEMPLATE_COLUMNS) {
      if (!autoRelaxedKeys.includes(spec.key)) continue;
      const relaxedOn = sheetsUsed.filter((s) => sheetRelaxed.get(s)?.has(spec.key));
      const enforcedOn = sheetsUsed.filter(
        (s) => requiredKeys.includes(spec.key) && !sheetRelaxed.get(s)?.has(spec.key),
      );
      if (enforcedOn.length === 0) {
        // Relaxed on every used sheet (the usual single-sheet case): keep the
        // original concise workbook wording.
        const tail =
          spec.key === 'dateOfJoining'
            ? 'rows without it import normally (blank DOJ saves as DRAFT unless a default joining date is set).'
            : 'rows without it import normally.';
        warnings.push(`Column "${spec.label}" is not in this workbook — its required check was auto-relaxed; ${tail}`);
      } else {
        // Relaxed on some sheets only, because those sheets lack the column.
        const relaxedNames = relaxedOn.map((n) => `"${n}"`).join(', ');
        const enforcedNames = enforcedOn.map((n) => `"${n}"`).join(', ');
        const dojTail =
          spec.key === 'dateOfJoining'
            ? ' Rows without it there import normally (blank DOJ saves as DRAFT unless a default joining date is set).'
            : ' Rows without it there import normally.';
        warnings.push(
          `Column "${spec.label}" is missing from ${relaxedNames} — its required check was auto-relaxed for rows on ${relaxedNames}.${dojTail} Sheets with this column (${enforcedNames}) still require it.`,
        );
      }
    }
    const results: Array<{
      row: number;
      sheetName: string;
      employeeCode: string | null;
      outcome: 'CREATED' | 'SKIPPED_EXISTING' | 'REJECTED';
      employeeId?: string | null;
      employeeStatus?: string;
      reason: string | null;
    }> = [];
    const importId = randomUUID();
    const importedAt = new Date().toISOString();
    let employees = 0;
    let bankAccounts = 0;
    let activeCount = 0;
    let draftCount = 0;
    let skipped = 0;
    let skippedExisting = 0;
    let defaultDojApplied = 0;

    for (const item of candidates) {
      const { values } = item;
      const code = values.employeeCode ? values.employeeCode.trim() : '';
      const labelPrefix = `${item.sheetName} row ${item.rowNumber}`;
      const rowErrors = [...item.formatErrors];

      // Default DOJ: applied to a per-row copy only when the row's own DOJ is
      // blank, so fieldSummary.provided still reflects what the file held.
      const hasOwnDoj = Boolean(values.dateOfJoining && values.dateOfJoining.trim() !== '');
      const receivedDefaultDoj = Boolean(defaultDoj && !hasOwnDoj);
      const effectiveValues = receivedDefaultDoj
        ? { ...values, dateOfJoining: defaultDoj }
        : values;

      // A cell that failed format validation is reported for its format;
      // do not ALSO say it is "missing required" because it nulled out.
      const requiredForMissing = item.requiredKeys.filter((k) => !item.invalidKeys.includes(k));
      const missingLabels = missingRequiredMasterLabels(effectiveValues, requiredForMissing);
      if (missingLabels.length > 0) {
        rowErrors.push(`missing required: ${missingLabels.join(', ')}`);
      }
      if (!code) {
        const detail = rowErrors.join('; ') || 'Emp Code is empty';
        errors.push({ row: item.rowNumber, message: `${labelPrefix}: ${detail}` });
        results.push({ row: item.rowNumber, sheetName: item.sheetName, employeeCode: null, outcome: 'REJECTED', reason: detail });
        skipped++;
        continue;
      }
      if (seenCodes.has(code)) {
        const detail = `Employee code ${code} appears more than once in this file — not imported`;
        errors.push({ row: item.rowNumber, message: `${labelPrefix}: ${detail}` });
        results.push({ row: item.rowNumber, sheetName: item.sheetName, employeeCode: code, outcome: 'REJECTED', reason: detail });
        skipped++;
        continue;
      }

      if (rowErrors.length > 0) {
        const detail = rowErrors.join('; ');
        errors.push({ row: item.rowNumber, message: `${labelPrefix}: ${detail}` });
        results.push({ row: item.rowNumber, sheetName: item.sheetName, employeeCode: code, outcome: 'REJECTED', reason: detail });
        skipped++;
        continue;
      }
      // Only a row that passed validation claims its employee code in this
      // file: a rejected row must not block a later valid row with that code.
      seenCodes.add(code);

      if (existingCodes.has(code)) {
        skippedExisting++;
        results.push({
          row: item.rowNumber,
          sheetName: item.sheetName,
          employeeCode: code,
          outcome: 'SKIPPED_EXISTING',
          reason: 'Employee code already exists — skipped, never duplicated',
        });
        continue;
      }

      const stateCode = resolveStateCode(values.state);
      const locId = (stateCode ? locByState.get(stateCode) : undefined) || requestedLocation || firstLocationId;
      if (values.bankAccountNumber && !values.ifsc) {
        warnings.push(`${labelPrefix}: bank account not added (IFSC Code is blank); employee row still imported`);
      }

      const body = buildMasterEmployeeBody(effectiveValues, locId);
      try {
        const created = (await this.employees.create(context.tenantId, body, undefined, { source: 'IMPORT' })) as {
          id?: string;
          bankAccounts?: unknown[];
        };
        employees++;
        if (receivedDefaultDoj) defaultDojApplied++;
        existingCodes.add(code);
        const st = String((body as { status?: string }).status ?? '');
        if (st === 'ACTIVE') activeCount++;
        if (st === 'DRAFT') draftCount++;
        bankAccounts += Array.isArray(created?.bankAccounts) ? created.bankAccounts.length : 0;
        results.push({
          row: item.rowNumber,
          sheetName: item.sheetName,
          employeeCode: code,
          outcome: 'CREATED',
          employeeId: created.id ?? null,
          employeeStatus: st,
          reason:
            st === 'DRAFT'
              ? 'Uploaded — created as DRAFT because DOJ is blank'
              : st === 'EXITED'
                ? 'Uploaded and saved as EXITED'
                : 'Uploaded and saved as ACTIVE',
        });
      } catch (error) {
        // Controlled domain errors (ValidationError, BadRequestException,
        // ConflictException...) carry PII-free messages. A raw driver/SQL
        // error can name constraints and columns: never surface its text.
        const controlled = error instanceof HttpException || error instanceof ValidationError;
        const detail = controlled
          ? (error instanceof Error ? error.message : 'validation failed').slice(0, 200)
          : 'could not save this employee row (the database rejected it; check dates and statutory formats)';
        errors.push({
          row: item.rowNumber,
          message: `${labelPrefix}: ${detail}`,
        });
        results.push({ row: item.rowNumber, sheetName: item.sheetName, employeeCode: code, outcome: 'REJECTED', reason: detail });
        skipped++;
      }
    }

    const totalRows = candidates.length;
    const fieldSummary = MASTER_TEMPLATE_COLUMNS.map((spec) => {
      const provided = candidates.filter((c) => {
        const v = c.values[spec.key];
        return v !== null && v !== undefined && String(v).trim() !== '';
      }).length;
      const invalid = candidates.filter((c) => c.invalidKeys.includes(spec.key)).length;
      return {
        key: spec.key,
        header: spec.header.trim(),
        colLetter: spec.colLetter,
        label: spec.label,
        required: enforcedKeys.has(spec.key),
        autoRelaxed: autoRelaxedKeys.includes(spec.key),
        inFile: inFileKeys.has(spec.key),
        provided,
        missing: totalRows - provided,
        invalid,
      };
    });

    const layout: MasterLayoutReport = {
      sheetsUsed,
      skippedSheets: [...skippedSheets],
      headerRows,
      matchedColumnsCount: inFileKeys.size,
      unmappedColumns: [...unmappedSet],
      skippedInstructionOrBlankRows,
      skippedFooterRows,
      relaxMissingColumns,
      autoRelaxedColumns,
      defaultDojApplied,
    };

    if (employees > 0 || errors.length > 0) {
      await this.db.withTenant(context.tenantId, async (client) => {
        await writeAuditLog(client, {
          tenantId: context.tenantId,
          actorId: context.userId,
          action: 'employee_import.master_xlsx_imported',
          entity: 'tenant',
          entityId: context.tenantId,
          after: {
            importId,
            employees,
            bankAccounts,
            active: activeCount,
            draft: draftCount,
            skippedExisting,
            rejected: errors.length,
            requiredFields: [...requiredKeys].sort(),
            autoRelaxed: [...autoRelaxedKeys].sort(),
            defaultDojApplied,
          },
        });
      });
    }

    return {
      importId,
      importedAt,
      imported: { employees, bankAccounts, active: activeCount, draft: draftCount },
      skipped,
      skippedExisting,
      errors,
      warnings,
      skippedSheets,
      unmappedColumns: layout.unmappedColumns,
      results,
      fieldSummary,
      layout,
    };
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
      if (entry.columnFields !== undefined && entry.columnFields !== null) {
        const fields = readColumnFields(entry.columnFields, `mappings.bySheet["${sheet}"].columnFields`);
        if (Object.keys(fields).length > 0) mapped.columnFields = fields;
      }
      out.bySheet[sheet] = mapped;
    }
  }
  return out;
}

/**
 * The column override object: column key -> canonical field.
 *
 * The key is a header as written (matched through normalizeHeader, so case and
 * punctuation do not matter) or a 1-based column number as digits. The field
 * must be one the onboarding parser produces - a typo is refused, never
 * silently ignored - and a column whose name looks like a secret is refused:
 * the parser never maps one, and a saved mapping must not be the way around
 * that rule.
 */
function readColumnFields(input: unknown, label: string): Record<string, string> {
  if (typeof input !== 'object' || input === null || Array.isArray(input)) {
    throw new BadRequestException(`${label} must be an object mapping a column to a field`);
  }
  const out: Record<string, string> = {};
  for (const [key, value] of Object.entries(input as Record<string, unknown>)) {
    const columnKey = key.trim();
    if (columnKey === '' || columnKey.length > 200) {
      throw new BadRequestException(`${label} has an empty or oversized column key`);
    }
    if (looksLikeCredentialHeader(columnKey)) {
      throw new BadRequestException(
        `${label}["${columnKey}"]: a column that looks like it carries a secret is never mapped`,
      );
    }
    if (typeof value !== 'string' || !CANONICAL_FIELDS.has(value)) {
      throw new BadRequestException(`${label}["${columnKey}"] is not a field of an employee row`);
    }
    out[columnKey] = value;
  }
  return out;
}

/** The body of POST /v1/employee-imports/mappings, validated. */
function readMappingInput(body: unknown): MappingInput {
  if (body === null || typeof body !== 'object' || Array.isArray(body)) {
    throw new BadRequestException('the mapping must be an object');
  }
  const raw = body as Record<string, unknown>;
  const sheetName = typeof raw.sheetName === 'string' ? raw.sheetName.trim() : '';
  if (sheetName === '' || sheetName.length > 200) {
    throw new BadRequestException('sheetName is required (200 characters at most)');
  }
  const headerFingerprint = typeof raw.headerFingerprint === 'string' ? raw.headerFingerprint.trim() : '';
  if (headerFingerprint.length < 8 || headerFingerprint.length > 128) {
    throw new BadRequestException('headerFingerprint is required (8 to 128 characters)');
  }
  const label = typeof raw.label === 'string' ? raw.label.trim() : '';
  if (label === '' || label.length > 120) {
    throw new BadRequestException('label is required (120 characters at most)');
  }
  const columnFields =
    raw.columnFields === undefined || raw.columnFields === null
      ? {}
      : readColumnFields(raw.columnFields, 'columnFields');
  let locationId: string | null = null;
  if (raw.locationId !== undefined && raw.locationId !== null) {
    requireUuid(String(raw.locationId), 'locationId');
    locationId = String(raw.locationId);
  }
  let employmentType: string | null = null;
  if (raw.employmentType !== undefined && raw.employmentType !== null) {
    if (!isEmploymentType(raw.employmentType)) {
      throw new BadRequestException('employmentType is not an employment type');
    }
    employmentType = String(raw.employmentType);
  }
  return { sheetName, headerFingerprint, label, columnFields, locationId, employmentType };
}

/** A saved mapping as the API returns it. */
function shapeMapping(row: SavedMappingDb): Record<string, unknown> {
  return {
    id: row.id,
    sheetName: row.sheet_name,
    headerFingerprint: row.header_fingerprint,
    label: row.label,
    columnFields: row.column_fields,
    locationId: row.location_id,
    employmentType: row.employment_type,
    createdBy: row.created_by,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

/** The identity of a saved mapping: one per sheet layout. */
function mappingKey(sheetName: string, headerFingerprint: string): string {
  return `${sheetName}\u0000${headerFingerprint}`;
}

/**
 * The mappings a batch actually used, saved defaults and column overrides
 * included - so the batch says what the preview showed.
 */
function effectiveMappings(
  mappings: Mappings,
  sheets: ParsedSheet[],
  savedFor: (sheetName: string) => SavedMapping | undefined,
): Mappings {
  const out: Mappings = {};
  if (mappings.locationId) out.locationId = mappings.locationId;
  if (mappings.employmentType) out.employmentType = mappings.employmentType;
  const bySheet: Record<string, SheetMapping> = {};
  for (const sheet of sheets) {
    const explicit = mappings.bySheet?.[sheet.name] ?? {};
    const saved = savedFor(sheet.name);
    const entry: SheetMapping = {};
    const locationId = explicit.locationId ?? mappings.locationId ?? saved?.location_id ?? undefined;
    const employmentType =
      explicit.employmentType ?? mappings.employmentType ?? saved?.employment_type ?? undefined;
    const columnFields = { ...(saved?.column_fields ?? {}), ...(explicit.columnFields ?? {}) };
    if (locationId) entry.locationId = locationId;
    if (employmentType) entry.employmentType = employmentType;
    if (Object.keys(columnFields).length > 0) entry.columnFields = columnFields;
    if (Object.keys(entry).length > 0) bySheet[sheet.name] = entry;
  }
  if (Object.keys(bySheet).length > 0) out.bySheet = bySheet;
  return out;
}

/**
 * Rewrite a sheet's header row so the parser reads the columns a mapping
 * assigns.
 *
 * The parser is the only extractor in this system, so the mapping is applied
 * BEFORE it, not after: an overridden column's header becomes the parser's own
 * canonical name for that field, and a column that would otherwise have
 * claimed the same field is renamed to something the parser does not know
 * (its data is then reported as unmapped, which is the truth). The row then
 * comes out of the same readers as a default-mapped row - dates parsed,
 * identifiers validated, sourceColumns filled in - nothing is re-extracted by
 * hand.
 *
 * Returns null when no column of the sheet matches the mapping.
 */
function remapHeaderRow(
  sheet: WorkbookSheet,
  parsed: ParsedSheet,
  columnFields: Record<string, string>,
): WorkbookSheet | null {
  if (parsed.headerRow === null) return null;

  const wanted = new Map<number, string>();
  for (const [key, field] of Object.entries(columnFields)) {
    const column = matchColumn(parsed.columns, key);
    if (column) wanted.set(column.index, field);
  }
  if (wanted.size === 0) return null;

  const claimed = new Set(wanted.values());
  const headerIndex = parsed.headerRow - 1;
  const originalHeader = sheet.rows[headerIndex] ?? [];
  const originalHeaderRaw = originalHeader.map((cell) => cell.raw);

  const width = Math.max(originalHeader.length, ...wanted.keys());
  const header: WorkbookCell[] = [];
  for (let index = 1; index <= width; index += 1) {
    const cell = originalHeader[index - 1];
    const override = wanted.get(index);
    if (override) {
      header.push(headerCell(HEADER_FOR_FIELD.get(override) ?? override));
      continue;
    }
    const column = parsed.columns.find((candidate) => candidate.index === index);
    if (cell && column?.field && claimed.has(column.field)) {
      header.push(headerCell(`${column.header} (superseded by saved mapping)`));
      continue;
    }
    header.push(cell ?? headerCell(''));
  }

  const rows = sheet.rows.map((cells, rowIndex) => {
    if (rowIndex === headerIndex) return header;
    // A sheet pasted twice repeats its header inside the data, and the
    // parser skips that row. It compares against the header it was given, so
    // a repeated row carrying the ORIGINAL headings is rewritten to the new
    // ones - the skip survives the rename.
    if (
      rowIndex > headerIndex &&
      isRepeatedHeaderRow(cells.map((cell) => cell.raw), originalHeaderRaw)
    ) {
      return header;
    }
    return cells;
  });
  return { ...sheet, rows };
}

/** The column a mapping key names: a 1-based index as digits, or a header. */
function matchColumn(
  columns: ParsedSheet['columns'],
  key: string,
): ParsedSheet['columns'][number] | undefined {
  const trimmed = key.trim();
  if (/^\d+$/.test(trimmed)) {
    const index = Number(trimmed);
    return columns.find((column) => column.index === index);
  }
  const normalized = normalizeHeader(trimmed);
  if (normalized === '') return undefined;
  return columns.find((column) => normalizeHeader(column.header) === normalized);
}

/** A header cell, as the workbook reader would have made it. */
function headerCell(text: string): WorkbookCell {
  return { raw: text, kind: text === '' ? 'EMPTY' : 'TEXT', text };
}

/**
 * One sheet's effective mapping.
 *
 * Precedence: the request's own per-sheet value, then the request's global
 * value, then the saved fingerprint mapping's default, then the parser's own.
 */
function sheetMapping(
  mappings: Mappings,
  sheetName: string,
  saved?: SavedMapping,
): SheetMapping {
  const perSheet = mappings.bySheet?.[sheetName] ?? {};
  return {
    locationId: perSheet.locationId ?? mappings.locationId ?? saved?.location_id ?? undefined,
    employmentType:
      perSheet.employmentType ?? mappings.employmentType ?? saved?.employment_type ?? undefined,
    columnFields: { ...(saved?.column_fields ?? {}), ...(perSheet.columnFields ?? {}) },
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

function responseRow(
  row: StagedRow,
  candidateCodeById: Map<string, string> = new Map(),
): Record<string, unknown> {
  const candidateEmployeeId =
    row.outcome === 'NEEDS_DECISION' &&
    typeof row.data?.candidateEmployeeId === 'string' &&
    row.data.candidateEmployeeId.length > 0
      ? row.data.candidateEmployeeId
      : null;
  return {
    sheet: row.sheetName,
    row: row.sheetRow,
    employeeCode: row.employeeCode,
    fullName: row.fullName,
    outcome: row.outcome,
    reason: row.reason,
    candidateEmployeeId,
    candidateEmployeeCode: candidateEmployeeId ? candidateCodeById.get(candidateEmployeeId) ?? null : null,
  };
}

function responseRowDb(
  row: {
    sheet_name: string;
    sheet_row: number;
    outcome: string;
    reason: string | null;
    employee_code: string | null;
    full_name: string | null;
    employee_id: string | null;
    data?: any;
  },
  candidateCodeById: Map<string, string> = new Map(),
): Record<string, unknown> {
  const candidateEmployeeId =
    row.outcome === 'NEEDS_DECISION' &&
    typeof row.data?.candidateEmployeeId === 'string' &&
    row.data.candidateEmployeeId.length > 0
      ? row.data.candidateEmployeeId
      : null;
  return {
    sheet: row.sheet_name,
    row: row.sheet_row,
    employeeCode: row.employee_code,
    fullName: row.full_name,
    outcome: row.outcome,
    reason: row.reason,
    employeeId: row.employee_id,
    candidateEmployeeId,
    candidateEmployeeCode: candidateEmployeeId
      ? candidateCodeById.get(candidateEmployeeId) ?? null
      : null,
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
