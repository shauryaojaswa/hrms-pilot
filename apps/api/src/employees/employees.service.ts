import { BadRequestException, Inject, Injectable, NotFoundException } from '@nestjs/common';
import type pg from 'pg';
import { DatabaseService } from '../db/database.service.js';
import { writeAuditLog } from '../audit/audit-log.js';

import { ValidationError, isUuid, isDateString } from '../common/validation.js';
import { assertSpreadsheetSafeText } from '../common/spreadsheet.js';
import { validateIfsc } from '../common/ifsc.js';
import { isPaiseString } from './employees.validation.js';
import { loadTenantPolicyForDate } from '../payroll/payroll-policy.js';
import { allocateEmployeeCode, readEmployeeCodePolicy } from './employee-code-policy.js';
import { applyEsiContinuation, esiApplicabilityForMonthly, esiContributionPeriodKey } from '../payroll/esi-applicability.js';
import { VERIFIED_RULE_PACKS, type ComponentDef } from '@hrms/payroll-engine';

import {
  APPRENTICE_STATUTORY_FLAGS,
  EMPLOYMENT_TYPES,
  filterStatutoryFlags,
  isApprenticeEmploymentType,
  isEmploymentType,
  isValidEmail,
  maskAccountNumber,
  maskIdentifierTail,
  validateAddress,
  validateSalaryVersionBody,
} from './employees.validation.js';
import {
  assertRequiredCustomFields,
  loadFieldDefinitions,
  validateCustomFields,
  visibleCustomFields,
  type FieldDefinition,
} from '../employee-fields/employee-fields.service.js';
import {
  decryptIdentifier,
  decryptIdentifierSafe,
  encryptIdentifier,
  normalizePan,
} from '../common/crypto.js';



@Injectable()
export class EmployeesService {
  constructor(@Inject(DatabaseService) private readonly db: DatabaseService) {}

  async list(tenantId: string, q: any) {
    const search = (q?.search ?? '').toString().trim();
    const status = q?.status;
    const locationId = q?.locationId;
    const pan = (q?.pan ?? '').toString().trim();
    const panMissingRaw = q?.panMissing;
    let panMissing: string | null = null;
    if (panMissingRaw !== undefined && panMissingRaw !== null && panMissingRaw !== '') {
      if (panMissingRaw !== 'true' && panMissingRaw !== 'false') {
        throw new ValidationError('panMissing filter must be true or false');
      }
      panMissing = panMissingRaw;
    }
    const page = Math.max(1, Number(q?.page) || 1);
    const pageSize = Math.min(200, Math.max(1, Number(q?.pageSize) || 50));
    const offset = (page - 1) * pageSize;
    // ONE filter on a company-defined field: `?customField=vehicle_number:MH12`.
    // The key and the value are parameters, never string-concatenated into the
    // statement - a filter may not be a way to write SQL.
    const customFilter = parseCustomFieldFilter(q?.customField);
    const includeInactiveFields = isTrue(q?.includeInactiveFields);
    return this.db.withTenant(tenantId, async (c) => {
      // The company's own fields: what they are called, and which of them
      // this tenant may still see. One query for the whole page.
      const definitions = await loadFieldDefinitions(c, tenantId);
      // PAN lookup: ciphertext is not searchable, so decrypt-and-compare within
      // the tenant (a tenant has ~200 employees; this is fine and documented).
      if (pan) {
        const wanted = normalizePan(pan);
        const all = await c.query(`SELECT e.* FROM employees e WHERE e.tenant_id=$1 ORDER BY e.created_at DESC`, [tenantId]);
        const matched = all.rows.filter((r: any) => {
          const dec = decryptIdentifierSafe(r.pan);
          return dec !== null && normalizePan(dec) === wanted;
        });
        const items = await this.mapEmployees(c, tenantId, matched, definitions, includeInactiveFields);
        return { items, total: items.length, page: 1, pageSize: items.length || 1 };
      }
      const params: any[] = [tenantId];
      let where = 'WHERE e.tenant_id=$1';
      if (search) {
        params.push(`%${search}%`);
        where += ` AND (e.employee_code ILIKE $${params.length} OR e.full_name ILIKE $${params.length})`;
      }
      if (status) {
        params.push(status);
        where += ` AND e.status=$${params.length}`;
      }
      if (locationId) {
        params.push(locationId);
        where += ` AND e.location_id=$${params.length}`;
      }
      if (panMissing !== null) {
        params.push(panMissing);
        where += ` AND coalesce(e.statutory_flags->>'panMissing', 'false') = $${params.length}`;
      }
      if (customFilter) {
        const keyIndex = params.length + 1;
        const valueIndex = params.length + 2;
        params.push(customFilter.key, customFilter.value);
        where += ` AND e.custom_fields ->> $${keyIndex} = $${valueIndex}`;
      }
      const countRes = await c.query(`SELECT count(*)::int AS c FROM employees e ${where}`, params);
      const total = countRes.rows[0].c;
      params.push(pageSize, offset);
      const rows = await c.query(
        `SELECT e.* FROM employees e ${where} ORDER BY e.created_at DESC LIMIT $${params.length-1} OFFSET $${params.length}`,
        params,
      );
      // One query for the whole page — never one per row. A 50-row page used to
      // cost 52 round trips, which is what made the list crawl under load.
      const items = await this.mapEmployees(c, tenantId, rows.rows, definitions, includeInactiveFields);
      return { items, total, page, pageSize };
    });
  }

  /** Map a page of employees with ONE extra query for their bank accounts. */
  private async mapEmployees(
    c: pg.PoolClient,
    tenantId: string,
    rows: any[],
    definitions: FieldDefinition[],
    includeInactiveFields: boolean,
  ) {
    if (rows.length === 0) return [];
    const ids = rows.map((row) => row.id);
    const accounts = await c.query(
      `SELECT id, employee_id, account_holder, account_number, ifsc, bank_name, is_primary, status
         FROM employee_bank_accounts
        WHERE tenant_id=$1 AND employee_id = ANY($2::uuid[])
        ORDER BY created_at`,
      [tenantId, ids],
    );
    // The current CTC, so a list page does not have to ask for it row by row.
    const salary = await c.query(
      `SELECT DISTINCT ON (employee_id) employee_id, ctc_paisa
         FROM employee_salary_versions
        WHERE tenant_id=$1 AND employee_id = ANY($2::uuid[])
          AND valid_from <= current_date
          AND (valid_to IS NULL OR valid_to >= current_date)
        ORDER BY employee_id, valid_from DESC`,
      [tenantId, ids],
    );
    const byEmployee = new Map<string, any[]>();
    for (const account of accounts.rows) {
      const list = byEmployee.get(account.employee_id) ?? [];
      list.push({
        id: account.id,
        accountHolder: account.account_holder,
        accountNumberMasked: maskAccountNumber(account.account_number),
        ifsc: account.ifsc,
        bankName: account.bank_name ?? undefined,
        isPrimary: account.is_primary,
        status: account.status,
      });
      byEmployee.set(account.employee_id, list);
    }
    const ctcByEmployee = new Map<string, string>(
      salary.rows.map((row: any) => [row.employee_id, String(row.ctc_paisa)]),
    );
    return rows.map((row) => ({
      id: row.id,
      employeeCode: row.employee_code,
      fullName: row.full_name,
      email: row.email ?? undefined,
      dateOfBirth: row.date_of_birth,
      gender: row.gender,
      dateOfJoining: row.date_of_joining,
      dateOfExit: row.date_of_exit ?? undefined,
      noticePeriodDays: row.notice_period_days ?? undefined,
      status: row.status,
      locationId: row.location_id,
      departmentId: row.department_id ?? undefined,
      designationId: row.designation_id ?? undefined,
      pan: decryptIdentifier(row.pan) ?? undefined,
      uan: decryptIdentifier(row.uan) ?? undefined,
      esicIpNumber: decryptIdentifier(row.esic_ip_number) ?? undefined,
      aadhaarRef: decryptIdentifier(row.aadhaar_ref) ?? undefined,
      // The owner's own columns: the father's name, the mobile number, how
      // the employee is engaged, the address and the company's own fields.
      fatherName: row.father_name ?? undefined,
      mobile: row.mobile ?? undefined,
      employmentType: row.employment_type ?? undefined,
      // The PF account number is a statutory identifier: it is stored
      // encrypted and it is only ever handed out MASKED.
      pfAccountNumberMasked: maskIdentifierTail(decryptIdentifierSafe(row.pf_account_number)),
      address: row.address ?? {},
      customFields: visibleCustomFields(definitions, row.custom_fields ?? {}, includeInactiveFields),
      statutoryFlags: row.statutory_flags ?? {},
      bankAccounts: byEmployee.get(row.id) ?? [],
      ctcPaise: ctcByEmployee.get(row.id) ?? null,
    }));
  }

  /**
   * Write-time uniqueness for non-null UAN and PAN within one tenant.
   * Identifier columns store randomized ciphertext, so equality is verified
   * after decryption inside the caller's transaction. A transaction-scoped
   * advisory lock (re-entrant within the same session) serializes concurrent
   * UAN/PAN writes for this tenant so two parallel requests cannot both pass.
   */
  private async assertIdentifiersUniqueOnWrite(
    c: pg.PoolClient,
    tenantId: string,
    uanPlain: string | null,
    panPlain: string | null,
    excludeEmployeeId?: string | null,
  ): Promise<void> {
    if (!uanPlain && !panPlain) return;
    await c.query(`SELECT pg_advisory_xact_lock(hashtextextended($1, 0))`, [`uan-pan:${tenantId}`]);
    const uan = uanPlain ? String(uanPlain).trim() : null;
    const pan = panPlain ? normalizePan(String(panPlain)) : null;
    const rows = await c.query<{ id: string; uan: string | null; pan: string | null }>(
      `SELECT id, uan, pan FROM employees WHERE tenant_id = $1 AND (uan IS NOT NULL OR pan IS NOT NULL)`,
      [tenantId],
    );
    for (const r of rows.rows) {
      if (excludeEmployeeId && r.id === excludeEmployeeId) continue;
      if (uan && r.uan) {
        const existingUan = decryptIdentifierSafe(r.uan);
        if (existingUan && existingUan === uan) {
          throw new ValidationError('DUPLICATE_UAN: UAN is already used by another employee of this tenant');
        }
      }
      if (pan && r.pan) {
        const existingPan = decryptIdentifierSafe(r.pan);
        if (existingPan && normalizePan(existingPan) === pan) {
          throw new ValidationError('DUPLICATE_PAN: PAN is already used by another employee of this tenant');
        }
      }
    }
  }

  /**
   * Create one employee.
   *
   * `existing` lets a caller that already holds a tenant transaction (the
   * onboarding import commits many rows at once) run this write on its own
   * client, so the rows and the batch that records them land together or not
   * at all. Without it the service opens its own transaction, as before.
   *
   * `opts.source` tells code allocation whether the request came from a person
   * typing a form (`MANUAL`, default) or a staged workbook (`IMPORT`). Allocation
   * runs inside `run` on the SAME transaction client as the employee insert, so
   * the sequence increment and the employee commit or roll back together. An
   * explicit `employeeCode` is never touched.
   */
  async create(
    tenantId: string,
    body: any,
    existing?: pg.PoolClient,
    opts?: { source?: 'MANUAL' | 'IMPORT' },
  ) {
    const run = async (c: pg.PoolClient) => {
      const incomingCode = body?.employeeCode == null ? '' : String(body.employeeCode).trim();
      if (incomingCode === '') {
        const source = opts?.source ?? 'MANUAL';
        const codePolicy = await readEmployeeCodePolicy(c, tenantId);
        const allowAuto =
          codePolicy.enabled &&
          (source === 'IMPORT' ? codePolicy.applyToImport : codePolicy.applyToManualCreate);
        if (allowAuto) {
          const allocated = await allocateEmployeeCode(c, tenantId);
          body = { ...(body ?? {}), employeeCode: allocated };
        }
      }
      this.validateEmployee(body, true);
      // Write-time UAN/PAN uniqueness for manual creates. Import commit enforces
      // the identical rule once per batch under the same advisory lock so a
      // multi-hundred-row import stays O(N), never O(N²) decrypts.
      if ((opts?.source ?? 'MANUAL') !== 'IMPORT') {
        await this.assertIdentifiersUniqueOnWrite(
          c,
          tenantId,
          body.uan ? String(body.uan).trim() : null,
          body.pan ? String(body.pan) : null,
        );
      }
      // The company's own fields: what they are called and which of them this
      // tenant may still see. One query, and the values are checked against
      // it before anything is written.
      const definitions = await loadFieldDefinitions(c, tenantId);
      const customFields = validateCustomFields(definitions, body.customFields);
      assertRequiredCustomFields(definitions, customFields);
      const employmentType = body.employmentType ?? null;
      const r = await c.query(
        `INSERT INTO employees (tenant_id, employee_code, full_name, email, date_of_birth, gender, date_of_joining, date_of_exit, notice_period_days, status, location_id, department_id, designation_id, pan, uan, esic_ip_number, aadhaar_ref, statutory_flags, father_name, mobile, employment_type, pf_account_number, address, custom_fields)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18::jsonb,$19,$20,$21,$22,$23::jsonb,$24::jsonb) RETURNING *`,
        [
          tenantId,
          body.employeeCode,
          body.fullName,
          // The employee's address, or nothing at all - see emailColumn().
          emailColumn(body.email),
          body.dateOfBirth,
          body.gender,
          body.dateOfJoining,
          body.dateOfExit ?? null,
          body.noticePeriodDays ?? null,
          body.status ?? 'DRAFT',
          body.locationId,
          body.departmentId ?? null,
          body.designationId ?? null,
          body.pan ? encryptIdentifier(normalizePan(String(body.pan))) : (body.pan ?? null),
          body.uan ? encryptIdentifier(String(body.uan).trim()) : (body.uan ?? null),
          body.esicIpNumber ? encryptIdentifier(String(body.esicIpNumber).trim()) : (body.esicIpNumber ?? null),
          body.aadhaarRef ? encryptIdentifier(String(body.aadhaarRef).trim()) : (body.aadhaarRef ?? null),
          // An apprentice's statutory flags are DERIVED from the employment
          // type: the request's flags are ignored and the derived set wins.
          JSON.stringify(
            isApprenticeEmploymentType(employmentType)
              ? APPRENTICE_STATUTORY_FLAGS
              : filterStatutoryFlags(body.statutoryFlags ?? {}),
          ),
          body.fatherName ?? null,
          body.mobile ?? null,
          employmentType,
          // A PF account number is a statutory identifier: encrypted exactly
          // like the UAN, and never returned in the clear.
          body.pfAccountNumber
            ? encryptIdentifier(String(body.pfAccountNumber).trim())
            : (body.pfAccountNumber ?? null),
          JSON.stringify(body.address ?? {}),
          JSON.stringify(customFields),
        ],
      );
      const emp = r.rows[0];
      // bank accounts
      if (Array.isArray(body.bankAccounts)) {
        for (const ba of body.bankAccounts) {
          // A bank account created with the employee is validated like one
          // added later: the shape first, then the RBI-derived directory.
          const ifscCheck = validateIfsc(ba.ifsc);
          if (!ifscCheck.ok) throw new BadRequestException(`bank account: ${ifscCheck.message}`);
          await c.query(
            `INSERT INTO employee_bank_accounts (tenant_id, employee_id, account_holder, account_number, ifsc, bank_name, is_primary, status)
             VALUES ($1,$2,$3,$4,$5,$6,$7,$8)`,
            [tenantId, emp.id, ba.accountHolder, ba.accountNumber, ba.ifsc, ba.bankName ?? null, ba.isPrimary ?? true, ba.status ?? 'PENDING_APPROVAL'],
          );
        }
      }
      return this.mapEmployee(c, tenantId, emp, definitions, false);
    };
    return existing ? run(existing) : this.db.withTenant(tenantId, run);
  }

  async get(tenantId: string, id: string, options: { includeInactiveFields?: boolean } = {}) {
    if (!isUuid(id)) throw new BadRequestException('id must be a uuid');
    return this.db.withTenant(tenantId, async (c) => {
      const definitions = await loadFieldDefinitions(c, tenantId);
      const r = await c.query('SELECT * FROM employees WHERE tenant_id=$1 AND id=$2', [tenantId, id]);
      if (r.rows.length === 0) throw new NotFoundException('employee not found');
      return this.mapEmployee(c, tenantId, r.rows[0], definitions, options.includeInactiveFields === true);
    });
  }

  /** Update one employee; `existing` as in create(). */
  async patch(tenantId: string, id: string, body: any, existing?: pg.PoolClient) {
    if (!isUuid(id)) throw new BadRequestException('id must be a uuid');
    this.validateEmployee(body, false);
    const run = async (c: pg.PoolClient) => {
      const existing = await c.query('SELECT * FROM employees WHERE tenant_id=$1 AND id=$2', [tenantId, id]);
      if (existing.rows.length === 0) throw new NotFoundException('employee not found');
      const old = existing.rows[0];
      // DOL < DOJ check on the MERGED row (a PATCH may set only one of the two
      // dates, or only flip status to EXITED). Without this the database's
      // check constraint fails with an internal error.
      const dayStr = (v: unknown): string | null => {
        if (v === null || v === undefined || v === '') return null;
        if (v instanceof Date) return v.toISOString().slice(0, 10);
        return String(v).slice(0, 10);
      };
      const nextDoj = dayStr(body.dateOfJoining !== undefined ? body.dateOfJoining : old.date_of_joining);
      const nextDol = dayStr(body.dateOfExit !== undefined ? body.dateOfExit : old.date_of_exit);
      if (nextDoj && nextDol && nextDol < nextDoj) {
        throw new ValidationError('dateOfExit must be on or after dateOfJoining');
      }
      await this.assertIdentifiersUniqueOnWrite(
        c,
        tenantId,
        body.uan !== undefined && body.uan !== null && String(body.uan).trim() !== '' ? String(body.uan).trim() : null,
        body.pan !== undefined && body.pan !== null && String(body.pan).trim() !== '' ? String(body.pan) : null,
        id,
      );
      const definitions = await loadFieldDefinitions(c, tenantId);
      // dateOfJoining change after salary versions exist
      if (body.dateOfJoining !== undefined && body.dateOfJoining !== old.date_of_joining) {
        const v = await c.query('SELECT count(*)::int AS c FROM employee_salary_versions WHERE tenant_id=$1 AND employee_id=$2', [tenantId, id]);
        if (v.rows[0].c > 0) throw new BadRequestException('cannot change dateOfJoining after salary versions exist');
      }
      const fields: string[] = [];
      const vals: any[] = [];
      let i = 1;
      const set = (col: string, val: any) => { fields.push(`${col}=$${i++}`); vals.push(val); };
      if (body.employeeCode !== undefined) set('employee_code', body.employeeCode);
      if (body.fullName !== undefined) set('full_name', body.fullName);
      if (body.email !== undefined) set('email', emailColumn(body.email));
      if (body.dateOfBirth !== undefined) set('date_of_birth', body.dateOfBirth);
      if (body.gender !== undefined) set('gender', body.gender);
      if (body.dateOfJoining !== undefined) set('date_of_joining', body.dateOfJoining);
      if (body.dateOfExit !== undefined) set('date_of_exit', body.dateOfExit);
      if (body.noticePeriodDays !== undefined) set('notice_period_days', body.noticePeriodDays);
      if (body.status !== undefined) set('status', body.status);
      if (body.locationId !== undefined) set('location_id', body.locationId);
      if (body.departmentId !== undefined) set('department_id', body.departmentId);
      if (body.designationId !== undefined) set('designation_id', body.designationId);
      if (body.pan !== undefined) set('pan', body.pan ? encryptIdentifier(normalizePan(String(body.pan))) : body.pan);
      if (body.uan !== undefined) set('uan', body.uan ? encryptIdentifier(String(body.uan).trim()) : body.uan);
      if (body.esicIpNumber !== undefined) set('esic_ip_number', body.esicIpNumber ? encryptIdentifier(String(body.esicIpNumber).trim()) : body.esicIpNumber);
      if (body.aadhaarRef !== undefined) set('aadhaar_ref', body.aadhaarRef ? encryptIdentifier(String(body.aadhaarRef).trim()) : body.aadhaarRef);
      // The owner's own columns.
      if (body.fatherName !== undefined) set('father_name', body.fatherName);
      if (body.mobile !== undefined) set('mobile', body.mobile);
      if (body.employmentType !== undefined) set('employment_type', body.employmentType);
      if (body.pfAccountNumber !== undefined) {
        set('pf_account_number', body.pfAccountNumber ? encryptIdentifier(String(body.pfAccountNumber).trim()) : body.pfAccountNumber);
      }
      if (body.address !== undefined) set('address', JSON.stringify(body.address));
      // An apprentice's statutory flags are DERIVED from the employment type:
      // the request's flags are ignored and the derived set wins.
      const wasApprentice = isApprenticeEmploymentType(old.employment_type);
      const effectiveEmploymentType =
        body.employmentType !== undefined ? body.employmentType : old.employment_type;
      if (body.statutoryFlags !== undefined) {
        set(
          'statutory_flags',
          JSON.stringify(
            isApprenticeEmploymentType(effectiveEmploymentType)
              ? APPRENTICE_STATUTORY_FLAGS
              : filterStatutoryFlags(body.statutoryFlags),
          ),
        );
      } else if (body.employmentType !== undefined && isApprenticeEmploymentType(effectiveEmploymentType)) {
        set('statutory_flags', JSON.stringify(APPRENTICE_STATUTORY_FLAGS));
      } else if (body.employmentType !== undefined && wasApprentice) {
        // Leaving the apprentice engagement: the derived all-off flags were
        // the apprentice's, not this employee's chosen set. They are cleared
        // so the engine applies its regular-employee defaults (PF on, ESI only
        // when the employer explicitly enables it) rather than keeping an
        // apprentice's exemptions for ever.
        set('statutory_flags', JSON.stringify({}));
      }
      // The company's own fields: the request's values are checked against
      // the definitions, and merged over what the employee already carries -
      // a `null` value removes the field, because "this employee does not
      // have that any more" is a thing an HR team says.
      if (body.customFields !== undefined) {
        const input = body.customFields as Record<string, unknown>;
        const checked = validateCustomFields(definitions, input);
        const merged: Record<string, unknown> = { ...((old.custom_fields ?? {}) as Record<string, unknown>) };
        for (const [key, value] of Object.entries(input)) {
          if (value === null || value === undefined) delete merged[key];
          else merged[key] = checked[key];
        }
        assertRequiredCustomFields(definitions, merged);
        set('custom_fields', JSON.stringify(merged));
      }

      if (fields.length > 0) {
        vals.push(tenantId, id);
        await c.query(`UPDATE employees SET ${fields.join(',')} WHERE tenant_id=$${i} AND id=$${i+1}`, vals);
      }
      // bank accounts update not supported beyond create
      const r = await c.query('SELECT * FROM employees WHERE tenant_id=$1 AND id=$2', [tenantId, id]);
      return this.mapEmployee(c, tenantId, r.rows[0], definitions, false);
    };
    return existing ? run(existing) : this.db.withTenant(tenantId, run);
  }

  /**
   * Bulk activation of DRAFT employees after onboarding import. Only DRAFT rows
   * with a joining date AND a work location become ACTIVE; incomplete rows stay
   * DRAFT and are reported with machine reason codes. All writes happen in ONE
   * tenant transaction with a single audit entry. Natural idempotency: a repeat
   * run finds already-ACTIVE rows outside status='DRAFT' and activates 0.
   */
  async bulkActivateDrafts(tenantId: string, body: any, actorId: string | null) {
    if (!body || typeof body !== 'object' || Array.isArray(body)) {
      throw new BadRequestException('body must be an object');
    }
    const hasAllDraft = body.allDraft === true;
    const hasIds = Array.isArray(body.employeeIds);
    if (hasAllDraft === hasIds) {
      throw new BadRequestException('provide either allDraft=true or employeeIds (not both)');
    }
    let idList: string[] | null = null;
    if (hasIds) {
      const raw: unknown[] = body.employeeIds;
      if (raw.length === 0 || raw.length > 500) {
        throw new BadRequestException('employeeIds must contain 1..500 ids');
      }
      const cleaned = raw.map((v) => String(v ?? '').trim());
      if (cleaned.some((id) => !isUuid(id))) throw new BadRequestException('employeeIds must all be uuids');
      idList = [...new Set(cleaned)].sort();
    }

    return this.db.withTenant(tenantId, async (client) => {
      if (idList !== null) {
        const found = await client.query<{ c: number }>(
          'SELECT count(*)::int AS c FROM employees WHERE tenant_id=$1 AND id = ANY($2::uuid[])',
          [tenantId, idList],
        );
        if ((found.rows[0]?.c ?? -1) !== idList.length) {
          throw new BadRequestException('one or more employeeIds were not found in this company');
        }
      }
      const params: any[] = [tenantId];
      let sql =`SELECT id, employee_code, date_of_joining::text AS date_of_joining, location_id
                 FROM employees
                WHERE tenant_id=$1 AND status='DRAFT'`;
      if (idList !== null) {
        params.push(idList);
        sql += ' AND id = ANY($2::uuid[])';
      }
      sql += ' ORDER BY employee_code FOR UPDATE';
      const cand = await client.query<{ id: string; employee_code: string; date_of_joining: string | null; location_id: string | null }>(sql, params);

      const eligibleIds: string[] = [];
      const skipped: Array<{ employeeCode: string; reason: string }> = [];
      for (const row of cand.rows) {
        if (row.date_of_joining === null || row.date_of_joining === '') {
          skipped.push({ employeeCode: row.employee_code, reason: 'JOINING_DATE_MISSING' });
        } else if (row.location_id === null || row.location_id === '') {
          skipped.push({ employeeCode: row.employee_code, reason: 'WORK_LOCATION_MISSING' });
        } else {
          eligibleIds.push(row.id);
        }
      }

      let activated = 0;
      if (eligibleIds.length > 0) {
        const upd = await client.query(
          `UPDATE employees SET status='ACTIVE' WHERE tenant_id=$1 AND status='DRAFT' AND id = ANY($2::uuid[])`,
          [tenantId, eligibleIds],
        );
        activated = upd.rowCount ?? 0;
        if (activated !== eligibleIds.length) {
          throw new BadRequestException('employee statuses changed concurrently — please retry');
        }
      }

      await writeAuditLog(client, {
        tenantId,
        actorId,
        action: 'employees.bulk_activate_drafts',
        entity: 'employee',
        entityId: null,
        after: { status: 'ACTIVE', activated, skippedCount: skipped.length, scopedByIds: idList !== null },
      });

      return {
        status: 'ACTIVE',
        activated,
        skippedCount: skipped.length,
        activatedIds: eligibleIds,
        skipped: skipped.slice(0, 200),
      };
    });
  }

  async listSalaryVersions(tenantId: string, employeeId: string) {
    if (!isUuid(employeeId)) throw new BadRequestException('id must be a uuid');
    return this.db.withTenant(tenantId, async (c) => {
      const r = await c.query(
        'SELECT id, structure_id, ctc_paisa, components, valid_from, valid_to, recorded_at FROM employee_salary_versions WHERE tenant_id=$1 AND employee_id=$2 ORDER BY valid_from DESC',
        [tenantId, employeeId],
      );
      return r.rows.map((x: any) => ({
        id: x.id,
        structureId: x.structure_id,
        ctcPaise: String(x.ctc_paisa),
        components: x.components,
        validFrom: x.valid_from,
        validTo: x.valid_to ?? null,
        recordedAt: x.recorded_at instanceof Date ? x.recorded_at.toISOString() : x.recorded_at,
      }));
    });
  }

  async createSalaryVersion(tenantId: string, employeeId: string, body: any, userId: string) {
    if (!isUuid(employeeId)) throw new BadRequestException('id must be a uuid');
    const validated = validateSalaryVersionBody(body);
    return this.db.withTenant(tenantId, async (c) => {
      // ensure employee exists
      // Serialize concurrent salary-version revisions for this employee. The
      // database trigger also takes a per-employee advisory lock and enforces
      // no-overlap with SQLSTATE 23P01, but locking the employee row here makes
      // the app path deterministic (one winner, others wait then fail cleanly
      // with a 409 instead of racing the close/insert sequence) (F-23/F-27).
      const emp = await c.query(
        'SELECT id, statutory_flags, employment_type FROM employees WHERE tenant_id=$1 AND id=$2 FOR UPDATE',
        [tenantId, employeeId],
      );
      if (emp.rows.length === 0) throw new NotFoundException('employee not found');
      const employeeRow = emp.rows[0];
      // structureId is OPTIONAL in the contract: the payroll manager adding an
      // employee by hand should not have to create a salary structure first.
      // Use the one they named, otherwise the tenant's first structure, and if
      // the tenant has none yet, create a "Default" one so manual entry works
      // from the very first employee.
      let structureId = validated.structureId;
      if (!structureId) {
        const s = await c.query('SELECT id FROM salary_structures WHERE tenant_id=$1 ORDER BY created_at LIMIT 1', [tenantId]);
        if (s.rows.length > 0) {
          structureId = s.rows[0].id;
        } else {
          const created = await c.query(
            `INSERT INTO salary_structures (tenant_id, name, status) VALUES ($1, 'Default', 'PUBLISHED') RETURNING id`,
            [tenantId],
          );
          structureId = created.rows[0].id;
        }
      }
      // previous open version
      const prev = await c.query(
        'SELECT id, ctc_paisa, components, valid_from, valid_to FROM employee_salary_versions WHERE tenant_id=$1 AND employee_id=$2 AND valid_to IS NULL ORDER BY valid_from DESC LIMIT 1',
        [tenantId, employeeId],
      );
      const beforeSnapshot = prev.rows.length > 0
        ? { ctcPaise: String(prev.rows[0].ctc_paisa), components: prev.rows[0].components, validFrom: prev.rows[0].valid_from, validTo: prev.rows[0].valid_to ?? null }
        : null;
      if (prev.rows.length > 0) {
        const p = prev.rows[0];
        if (validated.validFrom <= p.valid_from) throw new BadRequestException('validFrom must be after previous version validFrom');
        // close previous: valid_to = validFrom - 1 day
        const newValidTo = subtractDay(validated.validFrom);
        if (newValidTo < p.valid_from) throw new BadRequestException('validFrom too close to previous');
        await c.query(
          'UPDATE employee_salary_versions SET valid_to=$3 WHERE tenant_id=$1 AND id=$2',
          [tenantId, p.id, newValidTo],
        );
      }
      const r = await c.query(
        `INSERT INTO employee_salary_versions (tenant_id, employee_id, structure_id, ctc_paisa, components, valid_from, created_by)
         VALUES ($1,$2,$3,$4,$5::jsonb,$6,$7) RETURNING id, structure_id, ctc_paisa, components, valid_from, valid_to, recorded_at`,
        [tenantId, employeeId, structureId, validated.ctcPaise, JSON.stringify(validated.components), validated.validFrom, userId],
      );
      const x = r.rows[0];
      await writeAuditLog(c, {
        tenantId,
        actorId: userId,
        action: 'salary.updated',
        entity: 'employee',
        entityId: employeeId,
        before: beforeSnapshot,
        after: { salaryVersionId: x.id, ctcPaise: String(x.ctc_paisa), components: x.components, validFrom: x.valid_from, validTo: x.valid_to ?? null },
      });
      // O9: when the company opts in, the ESI flag is DECIDED from the new
      // version's fixed applicability basis - in the SAME transaction, so the
      // version and the flag commit (or roll back) together. Off by default:
      // nothing is read, written or audited beyond this check.
      await this.decideEsiApplicability(c, {
        tenantId,
        employeeId,
        salaryVersionId: x.id,
        validFrom: x.valid_from,
        statutoryFlags: employeeRow.statutory_flags ?? {},
        employmentType: employeeRow.employment_type ?? null,
        components: validated.components.components,
        monthly: validated.components.monthly,
        userId,
      });
      return {
        id: x.id,
        structureId: x.structure_id,
        ctcPaise: String(x.ctc_paisa),
        components: x.components,
        validFrom: x.valid_from,
        validTo: x.valid_to ?? null,
        recordedAt: x.recorded_at instanceof Date ? x.recorded_at.toISOString() : x.recorded_at,
      };
    });
  }

  /**
   * Decide the employee's ESI applicability flag from a new salary version.
   *
   * Opt-in per company (`policy.esiAutoApplicability`, default off). The
   * basis is the new version's FULL-month amounts of the configured basis
   * components (see `esi-applicability.ts`), compared with the ESI pack's own
   * wage limit. Apprentices never get ESI (owner decision 7), whatever the
   * basis says. Only `esi` is touched: every other statutory flag is
   * preserved, and the decision is audited with ids and amounts, never names.
   */
  private async decideEsiApplicability(
    c: pg.PoolClient,
    input: {
      tenantId: string;
      employeeId: string;
      salaryVersionId: string;
      validFrom: string | Date;
      statutoryFlags: Record<string, unknown>;
      employmentType: string | null;
      components: ComponentDef[];
      monthly: Record<string, string>;
      userId: string;
    },
  ): Promise<void> {
    const validFrom =
      input.validFrom instanceof Date
        ? input.validFrom.toISOString().slice(0, 10)
        : String(input.validFrom).slice(0, 10);
    const policy = await loadTenantPolicyForDate(c, input.tenantId, validFrom);
    if (policy.esiAutoApplicability !== true) return;

    const current = input.statutoryFlags ?? {};
    const disabled = current.personWithDisability === true || current.esiDisabled === true;
    const decision = esiApplicabilityForMonthly({
      monthly: input.monthly,
      components: input.components,
      policy,
      packs: VERIFIED_RULE_PACKS,
      asOf: validFrom,
      disabled,
    });
    const apprentice = isApprenticeEmploymentType(input.employmentType);
    // S.O. 2351(E) continuation within the contribution period (F-14), and
    // higher ₹25,000 disability ceiling where applicable (F-31).
    // Was the employee already covered and employed at the start of this
    // contribution period? Only then can S.O. 2351(E) carry coverage through a
    // mid-period ceiling cross. Fresh versions starting above the limit get
    // esi=false (see conventions-overlay tests).
    let coveredAtPeriodStart = false;
    if (!decision.applicable && current.esi === true && !apprentice) {
      const pk = esiContributionPeriodKey(validFrom); // 'YYYY-04' or 'YYYY-10'
      const periodStartIso = pk + '-01';
      if (periodStartIso < validFrom) {
        const prior = await c.query<{ ok: boolean }>(
          `SELECT EXISTS (
              SELECT 1 FROM employee_salary_versions
               WHERE tenant_id = $1 AND employee_id = $2
                 AND recorded_until IS NULL
                 AND valid_from <= $3::date
                 AND (valid_to IS NULL OR valid_to >= $3::date)
            ) AS ok`,
          [input.tenantId, input.employeeId, periodStartIso],
        );
        coveredAtPeriodStart = prior.rows[0]?.ok === true;
      }
    }
    const outcome = applyEsiContinuation(current, decision.applicable, { apprentice, coveredAtPeriodStart });
    const applicable = outcome.applicable;
    if (JSON.stringify(outcome.flags) !== JSON.stringify(current)) {
      await c.query(`UPDATE employees SET statutory_flags = $3::jsonb WHERE tenant_id=$1 AND id=$2`, [
        input.tenantId,
        input.employeeId,
        JSON.stringify(outcome.flags),
      ]);
    }
    await writeAuditLog(c, {
      tenantId: input.tenantId,
      actorId: input.userId,
      action: 'payroll.esi_applicability_decided',
      entity: 'employee',
      entityId: input.employeeId,
      after: {
        employeeId: input.employeeId,
        salaryVersionId: input.salaryVersionId,
        basisPaise: decision.basisPaise,
        limitPaise: decision.limitPaise,
        applicable,
        basisCodes: decision.basisCodes,
        basisMode: decision.basisMode,
        ...(apprentice ? { apprentice: true } : {}),
      },
    });
  }

  private validateEmployee(body: any, required: boolean) {
    if (!body || typeof body !== 'object' || Array.isArray(body)) throw new ValidationError('body must be an object');
    if (required) {
      if (typeof body.employeeCode !== 'string' || body.employeeCode.trim().length === 0) throw new ValidationError('employeeCode is required');
      if (typeof body.fullName !== 'string' || body.fullName.trim().length === 0) throw new ValidationError('fullName is required');
      // A draft may be saved with nothing but a name. Every other field is
      // optional and nullable, and is only validated when it is actually given.
      if (body.dateOfBirth !== undefined && body.dateOfBirth !== null && !isDateString(body.dateOfBirth)) throw new ValidationError('dateOfBirth must be a YYYY-MM-DD date');
      if (body.gender !== undefined && body.gender !== null && !['MALE','FEMALE','OTHER'].includes(body.gender)) throw new ValidationError('gender invalid');
      // A DRAFT may omit the date of joining too (the owner's register has
      // name-only rows); payroll refuses such an employee by name. Any other
      // status must say when the employment began.
      const draft = body.status === undefined || body.status === null || body.status === 'DRAFT';
      if (body.dateOfJoining !== undefined && body.dateOfJoining !== null && !isDateString(body.dateOfJoining)) {
        throw new ValidationError('dateOfJoining must be a YYYY-MM-DD date');
      }
      if (body.dateOfExit !== undefined && body.dateOfExit !== null && !isDateString(body.dateOfExit)) {
        throw new ValidationError('dateOfExit must be a YYYY-MM-DD date');
      }
      if (
        isDateString(body.dateOfJoining) &&
        typeof body.dateOfExit === 'string' &&
        isDateString(body.dateOfExit) &&
        body.dateOfExit < body.dateOfJoining
      ) {
        throw new ValidationError('dateOfExit must be on or after dateOfJoining');
      }
      if (!draft && !isDateString(body.dateOfJoining)) {
        throw new ValidationError('dateOfJoining is required unless the employee is a DRAFT');
      }
      if (body.locationId !== undefined && body.locationId !== null && !isUuid(body.locationId)) throw new ValidationError('locationId must be a uuid');
    } else {
      if (body.employeeCode !== undefined && (typeof body.employeeCode !== 'string' || body.employeeCode.trim().length === 0)) throw new ValidationError('employeeCode invalid');
      if (body.fullName !== undefined && (typeof body.fullName !== 'string' || body.fullName.trim().length === 0)) throw new ValidationError('fullName invalid');
      if (body.dateOfBirth !== undefined && body.dateOfBirth !== null && !isDateString(body.dateOfBirth)) throw new ValidationError('dateOfBirth invalid');
      if (body.gender !== undefined && body.gender !== null && !['MALE','FEMALE','OTHER'].includes(body.gender)) throw new ValidationError('gender invalid');
      if (body.dateOfJoining !== undefined && (body.dateOfJoining === null || !isDateString(body.dateOfJoining))) throw new ValidationError('dateOfJoining invalid');
      if (body.locationId !== undefined && body.locationId !== null && !isUuid(body.locationId)) throw new ValidationError('locationId invalid');
      if (body.departmentId !== undefined && body.departmentId !== null && !isUuid(body.departmentId)) throw new ValidationError('departmentId invalid');
      if (body.designationId !== undefined && body.designationId !== null && !isUuid(body.designationId)) throw new ValidationError('designationId invalid');
      if (body.dateOfExit !== undefined && body.dateOfExit !== null && !isDateString(body.dateOfExit)) throw new ValidationError('dateOfExit invalid');
      if (body.status !== undefined && !['DRAFT','ACTIVE','NOTICE','EXITED'].includes(body.status)) throw new ValidationError('status invalid');
    }
    if (body.noticePeriodDays !== undefined && body.noticePeriodDays !== null) {
      if (
        typeof body.noticePeriodDays !== 'number' ||
        !Number.isInteger(body.noticePeriodDays) ||
        body.noticePeriodDays < 0 ||
        body.noticePeriodDays > 365
      ) {
        throw new ValidationError('noticePeriodDays must be a whole number of days between 0 and 365');
      }
    }
    // The employee's address, checked in BOTH directions: create and patch
    // share this validator, and an address that enters the master data
    // unparsed is an address the payslip will never reach.
    //
    // An address that was never given - absent, null, or an empty string -
    // is not an error: an employee may have no address yet. Everything else
    // has to be an address, or it is refused.
    if (body.email !== undefined && body.email !== null && body.email !== '') {
      if (!isValidEmail(body.email)) throw new ValidationError('email is not a valid address');
    }
    // The owner's own columns: the father's name, the mobile number, the
    // employment type, the PF account number and the address. Create and
    // patch share this validator, so a value that is wrong on the way in is
    // refused on the way in - in both directions.
    this.validateOwnerFields(body);
    // `personal` is retired: it was an untyped bag nobody could trust, and
    // its contents now have named columns. A request that still sends it is
    // refused rather than silently ignored - an address dropped without a
    // word is an address the payslip never reaches.
    if (body.personal !== undefined) {
      throw new ValidationError(
        'personal is retired: use the named fields (address, email, mobile, fatherName)',
      );
    }
    if (
      body.customFields !== undefined &&
      (body.customFields === null ||
        typeof body.customFields !== 'object' ||
        Array.isArray(body.customFields))
    ) {
      throw new ValidationError('customFields must be an object');
    }
    if (body.statutoryFlags !== undefined) filterStatutoryFlags(body.statutoryFlags);
    if (body.bankAccounts !== undefined && !Array.isArray(body.bankAccounts)) throw new ValidationError('bankAccounts must be an array');
    // A name that a spreadsheet would read as a FORMULA must never enter the
    // system: it ends up in the statutory CSV, and the payroll manager who
    // opens that file in Excel would run it.
    assertSpreadsheetSafeText(body.fullName, 'fullName');
    assertSpreadsheetSafeText(body.employeeCode, 'employeeCode');
    assertSpreadsheetSafeText(body.fatherName, 'fatherName');
    for (const account of Array.isArray(body.bankAccounts) ? body.bankAccounts : []) {
      assertSpreadsheetSafeText((account as Record<string, unknown>)?.accountHolder, 'accountHolder');
    }
    // Manual create and patch must enforce the SAME identifier shapes the
    // import parser enforces: UAN is exactly 12 ASCII digits and PAN is
    // 5 letters + 4 digits + 1 letter (after trim/uppercase). Without this a
    // hyphenated or full-width UAN could be stored here yet never come from
    // an import, and reach statutory files later.
    if (body.uan !== undefined && body.uan !== null && String(body.uan).trim() !== '') {
      if (typeof body.uan !== 'string' || !/^\d{12}$/.test(body.uan.trim())) {
        throw new ValidationError('uan must be a 12-digit number');
      }
    }
    if (body.pan !== undefined && body.pan !== null && String(body.pan).trim() !== '') {
      if (typeof body.pan !== 'string' || !/^[A-Z]{5}[0-9]{4}[A-Z]$/.test(normalizePan(body.pan))) {
        throw new ValidationError('pan must be in the format AAAAA1234A');
      }
    }
    // Bidi override/embedding/isolate characters let text render backwards on
    // screen, payslip and statutory PDF (Trojan-Source display spoofing).
    for (const [val, label] of [
      [body.fullName, 'fullName'],
      [body.employeeCode, 'employeeCode'],
      [body.fatherName, 'fatherName'],
    ] as const) {
      if (typeof val === 'string' && /[\u202A-\u202E\u2066-\u2069]/.test(val)) {
        throw new ValidationError(`${label} must not contain bidirectional formatting control characters`);
      }
    }
  }

  /**
   * The owner's own columns, checked.
   *
   * A field that was never given is not an error - an employee may have no
   * father's name on file yet - but a field that IS given must be the right
   * shape, because these values are printed on statutory forms and dialled
   * by the company.
   */
  private validateOwnerFields(body: any): void {
    if (body.fatherName !== undefined && body.fatherName !== null) {
      if (typeof body.fatherName !== 'string') {
        throw new ValidationError('fatherName must be a string');
      }
      if (body.fatherName.trim().length > 120) {
        throw new ValidationError('fatherName must be 120 characters or fewer');
      }
    }
    if (body.mobile !== undefined && body.mobile !== null) {
      if (typeof body.mobile !== 'string') {
        throw new ValidationError('mobile must be a string');
      }
      if (!/^[+\d][\d\s()-]{5,19}$/.test(body.mobile.trim())) {
        throw new ValidationError('mobile must be a phone number');
      }
    }
    if (body.employmentType !== undefined && body.employmentType !== null) {
      if (!isEmploymentType(body.employmentType)) {
        throw new ValidationError(`employmentType must be one of ${EMPLOYMENT_TYPES.join(', ')}`);
      }
    }
    if (body.pfAccountNumber !== undefined && body.pfAccountNumber !== null) {
      if (typeof body.pfAccountNumber !== 'string') {
        throw new ValidationError('pfAccountNumber must be a string');
      }
      if (!/^[A-Za-z0-9-]{4,32}$/.test(body.pfAccountNumber.trim())) {
        throw new ValidationError('pfAccountNumber must be 4 to 32 letters, digits or dashes');
      }
    }
    if (body.address !== undefined && body.address !== null) {
      validateAddress(body.address, 'address');
    }
  }

  private async mapEmployee(
    c: pg.PoolClient,
    tenantId: string,
    r: any,
    definitions: FieldDefinition[],
    includeInactiveFields: boolean,
  ) {
    const ba = await c.query(
      'SELECT id, account_holder, account_number, ifsc, bank_name, is_primary, status FROM employee_bank_accounts WHERE tenant_id=$1 AND employee_id=$2 ORDER BY created_at',
      [tenantId, r.id],
    );
    const bankAccounts = ba.rows.map((x: any) => ({
      id: x.id,
      accountHolder: x.account_holder,
      accountNumberMasked: maskAccountNumber(x.account_number),
      ifsc: x.ifsc,
      bankName: x.bank_name ?? undefined,
      isPrimary: x.is_primary,
      status: x.status,
    }));
    const sf = r.statutory_flags ?? {};
    return {
      id: r.id,
      employeeCode: r.employee_code,
      fullName: r.full_name,
      // The address the employee gave, or nothing: an employee without one
      // has no address, and the response must not invent a placeholder.
      email: r.email ?? undefined,
      dateOfBirth: r.date_of_birth,
      gender: r.gender,
      dateOfJoining: r.date_of_joining,
      dateOfExit: r.date_of_exit ?? undefined,
      noticePeriodDays: r.notice_period_days ?? undefined,
      status: r.status,
      locationId: r.location_id,
      departmentId: r.department_id ?? undefined,
      designationId: r.designation_id ?? undefined,
      pan: decryptIdentifier(r.pan) ?? undefined,
      uan: decryptIdentifier(r.uan) ?? undefined,
      esicIpNumber: decryptIdentifier(r.esic_ip_number) ?? undefined,
      aadhaarRef: decryptIdentifier(r.aadhaar_ref) ?? undefined,
      // The owner's own columns.
      fatherName: r.father_name ?? undefined,
      mobile: r.mobile ?? undefined,
      employmentType: r.employment_type ?? undefined,
      // The PF account number is a statutory identifier: stored encrypted,
      // and only ever handed out MASKED.
      pfAccountNumberMasked: maskIdentifierTail(decryptIdentifierSafe(r.pf_account_number)),
      address: r.address ?? {},
      customFields: visibleCustomFields(definitions, r.custom_fields ?? {}, includeInactiveFields),
      statutoryFlags: sf,
      bankAccounts,
    };
  }

  /**
   * Add a bank account to an existing employee.
   *
   * Bank details change through maker-checker: the account starts
   * PENDING_APPROVAL and becomes ACTIVE only when a DIFFERENT user approves it.
   * The full account number is stored; every response masks it.
   */
  async addBankAccount(tenantId: string, employeeId: string, body: any, userId: string) {
    if (!isUuid(employeeId)) throw new BadRequestException('id must be a uuid');
    const holder = String(body?.accountHolder ?? '').trim();
    const number = String(body?.accountNumber ?? '').replace(/\s/g, '');
    const ifsc = String(body?.ifsc ?? '').trim().toUpperCase();
    if (holder.length === 0) throw new BadRequestException('accountHolder is required');
    assertSpreadsheetSafeText(holder, 'accountHolder');
    if (!/^\d{6,25}$/.test(number)) throw new BadRequestException('accountNumber must be 6-25 digits');
    // The shape comes first, then the directory: a code that looks right but
    // names no branch would be rejected by the bank AFTER the payroll is
    // locked, so it is refused here, while it can still be corrected.
    const ifscCheck = validateIfsc(ifsc);
    if (!ifscCheck.ok) throw new BadRequestException(ifscCheck.message);
    return this.db.withTenant(tenantId, async (c) => {
      const emp = await c.query('SELECT id FROM employees WHERE tenant_id=$1 AND id=$2', [tenantId, employeeId]);
      if (emp.rows.length === 0) throw new NotFoundException('employee not found');
      const inserted = await c.query(
        `INSERT INTO employee_bank_accounts
           (tenant_id, employee_id, account_holder, account_number, ifsc, bank_name, is_primary, status, created_by)
         VALUES ($1,$2,$3,$4,$5,$6,coalesce($7,false),'PENDING_APPROVAL',$8)
         RETURNING id, account_holder, account_number, ifsc, bank_name, is_primary, status, valid_from`,
        [tenantId, employeeId, holder, number, ifsc, body?.bankName ?? null, body?.isPrimary ?? false, userId],
      );
      await writeAuditLog(c, {
        tenantId,
        actorId: userId,
        action: 'bank_account.created',
        entity: 'bank_account',
        entityId: inserted.rows[0].id,
        after: { employeeId, accountHolder: holder, accountNumberMasked: '****' + String(number).slice(-4), ifsc, bankName: body?.bankName ?? null, isPrimary: body?.isPrimary ?? false, status: 'PENDING_APPROVAL' },
      });
      return maskBankRow(inserted.rows[0]);
    });
  }

  /**
   * Loans & advances.
   */
  async listLoans(tenantId: string, employeeId: string) {
    if (!isUuid(employeeId)) throw new BadRequestException('id must be a uuid');
    return this.db.withTenant(tenantId, async (c) => {
      const emp = await c.query('SELECT id FROM employees WHERE tenant_id=$1 AND id=$2', [tenantId, employeeId]);
      if (emp.rows.length === 0) throw new NotFoundException('employee not found');
      const loans = await c.query(
        `SELECT id, principal_paisa, interest_rate_bps, instalment_count, first_deduction_month, status, created_at, closed_at
           FROM employee_loans WHERE tenant_id=$1 AND employee_id=$2 ORDER BY created_at DESC`,
        [tenantId, employeeId],
      );
      const out: any[] = [];
      for (const l of loans.rows) {
        const inst = await c.query(
          `SELECT instalment_no, due_date, principal_paisa, interest_paisa, total_paisa, deducted
             FROM employee_loan_instalments WHERE tenant_id=$1 AND loan_id=$2 ORDER BY instalment_no`,
          [tenantId, l.id],
        );
        out.push({
          id: l.id,
          employeeId,
          principalPaise: String(l.principal_paisa),
          interestRateBps: l.interest_rate_bps,
          instalmentCount: l.instalment_count,
          firstDeductionMonth: String(l.first_deduction_month).slice(0, 7),
          status: l.status,
          createdAt: l.created_at instanceof Date ? l.created_at.toISOString() : l.created_at,
          closedAt: l.closed_at ? (l.closed_at instanceof Date ? l.closed_at.toISOString() : l.closed_at) : null,
          schedule: inst.rows.map((r: any) => ({
            instalmentNo: r.instalment_no,
            dueDate: String(r.due_date).slice(0, 10),
            principalPaise: String(r.principal_paisa),
            interestPaise: String(r.interest_paisa),
            totalPaise: String(r.total_paisa),
            deducted: r.deducted,
          })),
        });
      }
      return { items: out };
    });
  }

  async createLoan(tenantId: string, employeeId: string, body: any, userId?: string) {
    if (!isUuid(employeeId)) throw new BadRequestException('id must be a uuid');
    // validation
    if (!body || typeof body !== 'object' || Array.isArray(body)) throw new BadRequestException('body must be an object');
    const b = body as Record<string, unknown>;
    if (!isPaiseString(b.principalPaise)) throw new BadRequestException('principalPaise must be an integer paise string');
    const principal = BigInt(String(b.principalPaise));
    if (principal <= 0n) throw new BadRequestException('principal must be positive');
    const rateBps = Number(b.interestRateBps);
    if (!Number.isInteger(rateBps) || rateBps < 0) throw new BadRequestException('interestRateBps must be a non-negative integer');
    const count = Number(b.instalmentCount);
    if (!Number.isInteger(count) || count <= 0) throw new BadRequestException('instalmentCount must be a positive integer');
    if (typeof b.firstDeductionMonth !== 'string' || !/^\d{4}-\d{2}$/.test(b.firstDeductionMonth)) throw new BadRequestException('firstDeductionMonth must be YYYY-MM');
    // employee exists
    return this.db.withTenant(tenantId, async (c) => {
      const emp = await c.query('SELECT id FROM employees WHERE tenant_id=$1 AND id=$2', [tenantId, employeeId]);
      if (emp.rows.length === 0) throw new NotFoundException('employee not found');
      // at most one ACTIVE loan
      const active = await c.query(
        `SELECT count(*)::int AS c FROM employee_loans WHERE tenant_id=$1 AND employee_id=$2 AND status='ACTIVE'`,
        [tenantId, employeeId],
      );
      if (active.rows[0].c > 0) throw new BadRequestException('employee already has an ACTIVE loan');
      const firstMonth = b.firstDeductionMonth as string;
      const firstDate = `${firstMonth}-01`;
      const inserted = await c.query(
        `INSERT INTO employee_loans (tenant_id, employee_id, principal_paisa, interest_rate_bps, instalment_count, first_deduction_month, status)
         VALUES ($1,$2,$3,$4,$5,$6,'ACTIVE') RETURNING id`,
        [tenantId, employeeId, principal.toString(), rateBps, count, firstDate],
      );
      const loanId = inserted.rows[0].id;
      // compute schedule
      const schedule = computeLoanSchedule(principal, rateBps, count, firstMonth);
      for (const row of schedule) {
        await c.query(
          `INSERT INTO employee_loan_instalments (tenant_id, loan_id, instalment_no, due_date, principal_paisa, interest_paisa, total_paisa)
           VALUES ($1,$2,$3,$4,$5,$6,$7)`,
          [tenantId, loanId, row.no, row.dueDate, row.principal.toString(), row.interest.toString(), row.total.toString()],
        );
      }
      await writeAuditLog(c, {
        tenantId,
        actorId: userId ?? null,
        action: 'loan.created',
        entity: 'loan',
        entityId: loanId,
        after: { employeeId, principalPaise: String(principal), interestRateBps: rateBps, instalmentCount: count, firstDeductionMonth: firstMonth, schedule: schedule.map((row) => ({ instalmentNo: row.no, dueDate: row.dueDate, principalPaise: row.principal.toString(), interestPaise: row.interest.toString(), totalPaise: row.total.toString() })) },
      });
      return this.getLoanById(c, tenantId, employeeId, loanId);
    });
  }

  private async getLoanById(c: pg.PoolClient, tenantId: string, employeeId: string, loanId: string) {
    const loans = await c.query(
      `SELECT id, principal_paisa, interest_rate_bps, instalment_count, first_deduction_month, status, created_at, closed_at
         FROM employee_loans WHERE tenant_id=$1 AND id=$2`,
      [tenantId, loanId],
    );
    const l = loans.rows[0];
    const inst = await c.query(
      `SELECT instalment_no, due_date, principal_paisa, interest_paisa, total_paisa, deducted
         FROM employee_loan_instalments WHERE tenant_id=$1 AND loan_id=$2 ORDER BY instalment_no`,
      [tenantId, loanId],
    );
    return {
      id: l.id,
      employeeId,
      principalPaise: String(l.principal_paisa),
      interestRateBps: l.interest_rate_bps,
      instalmentCount: l.instalment_count,
      firstDeductionMonth: String(l.first_deduction_month).slice(0, 7),
      status: l.status,
      createdAt: l.created_at instanceof Date ? l.created_at.toISOString() : l.created_at,
      closedAt: l.closed_at ? (l.closed_at instanceof Date ? l.closed_at.toISOString() : l.closed_at) : null,
      schedule: inst.rows.map((r: any) => ({
        instalmentNo: r.instalment_no,
        dueDate: String(r.due_date).slice(0, 10),
        principalPaise: String(r.principal_paisa),
        interestPaise: String(r.interest_paisa),
        totalPaise: String(r.total_paisa),
        deducted: r.deducted,
      })),
    };
  }

  async closeLoan(tenantId: string, employeeId: string, loanId: string) {
    if (!isUuid(employeeId) || !isUuid(loanId)) throw new BadRequestException('id must be a uuid');
    return this.db.withTenant(tenantId, async (c) => {
      const row = await c.query(
        `SELECT id, status FROM employee_loans WHERE tenant_id=$1 AND employee_id=$2 AND id=$3`,
        [tenantId, employeeId, loanId],
      );
      if (row.rows.length === 0) throw new NotFoundException('loan not found');
      if (row.rows[0].status !== 'ACTIVE') throw new BadRequestException('loan is not active');
      await c.query(
        `UPDATE employee_loans SET status='CLOSED', closed_at=now() WHERE tenant_id=$1 AND id=$2`,
        [tenantId, loanId],
      );
      return this.getLoanById(c, tenantId, employeeId, loanId);
    });
  }

  async listReimbursements(tenantId: string, employeeId: string) {
    if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(employeeId)) throw new BadRequestException('id must be a uuid');
    return this.db.withTenant(tenantId, async (c) => {
      const emp = await c.query('SELECT id FROM employees WHERE tenant_id=$1 AND id=$2', [tenantId, employeeId]);
      if (emp.rows.length === 0) throw new NotFoundException('employee not found');
      const r = await c.query(
        'SELECT id, purpose, amount_paisa, incurred_on, proof_ref, status, created_at FROM employee_reimbursements WHERE tenant_id=$1 AND employee_id=$2 ORDER BY incurred_on DESC',
        [tenantId, employeeId],
      );
      return r.rows.map((x: any) => ({
        id: x.id,
        purpose: x.purpose,
        amountPaise: String(x.amount_paisa),
        incurredOn: x.incurred_on,
        proofRef: x.proof_ref ?? null,
        status: x.status,
        createdAt: x.created_at instanceof Date ? x.created_at.toISOString() : x.created_at,
      }));
    });
  }

  async createReimbursement(tenantId: string, employeeId: string, body: any, userId: string) {
    if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(employeeId)) throw new BadRequestException('id must be a uuid');
    const rawPurpose = body?.purpose;
    if (rawPurpose !== undefined && rawPurpose !== null && typeof rawPurpose !== 'string') throw new BadRequestException('purpose must be a string');
    const purpose = (typeof rawPurpose === 'string' ? rawPurpose : '').trim();
    if (purpose.length === 0) throw new BadRequestException('purpose is required');
    if (!/^-?\d+$/.test(String(body?.amountPaise ?? ''))) throw new BadRequestException('amountPaise must be integer paise string');
    if (typeof body?.incurredOn !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(body.incurredOn)) throw new BadRequestException('incurredOn must be YYYY-MM-DD');
    return this.db.withTenant(tenantId, async (c) => {
      const emp = await c.query('SELECT id FROM employees WHERE tenant_id=$1 AND id=$2', [tenantId, employeeId]);
      if (emp.rows.length === 0) throw new NotFoundException('employee not found');
      const r = await c.query(
        `INSERT INTO employee_reimbursements (tenant_id, employee_id, purpose, amount_paisa, incurred_on, proof_ref, created_by)
         VALUES ($1,$2,$3,$4,$5,$6,$7) RETURNING id, purpose, amount_paisa, incurred_on, proof_ref, status, created_at`,
        [tenantId, employeeId, purpose, body.amountPaise, body.incurredOn, body.proofRef ?? null, userId],
      );
      const x = r.rows[0];
      await writeAuditLog(c, {
        tenantId,
        actorId: userId,
        action: 'reimbursement.created',
        entity: 'reimbursement',
        entityId: x.id,
        after: { employeeId, purpose, amountPaise: String(x.amount_paisa), incurredOn: x.incurred_on, proofRef: x.proof_ref ?? null, status: x.status },
      });
      return {
        id: x.id,
        purpose: x.purpose,
        amountPaise: String(x.amount_paisa),
        incurredOn: x.incurred_on,
        proofRef: x.proof_ref ?? null,
        status: x.status,
        createdAt: x.created_at instanceof Date ? x.created_at.toISOString() : x.created_at,
      };
    });
  }

  async listFbp(tenantId: string, employeeId: string) {
    return this.db.withTenant(tenantId, async (c) => {
      const r = await c.query(
        'SELECT id, daily_paisa, effective_from, effective_to, created_at FROM employee_fbp WHERE tenant_id=$1 AND employee_id=$2 ORDER BY effective_from DESC',
        [tenantId, employeeId],
      );
      return r.rows.map((x: any) => ({
        id: x.id,
        dailyPaise: String(x.daily_paisa),
        effectiveFrom: x.effective_from,
        effectiveTo: x.effective_to ?? null,
        createdAt: x.created_at instanceof Date ? x.created_at.toISOString() : x.created_at,
      }));
    });
  }

  async createFbp(tenantId: string, employeeId: string, body: any, userId: string) {
    if (!/^-?\d+$/.test(String(body?.dailyPaise ?? ''))) throw new BadRequestException('dailyPaise must be integer paise string');
    if (typeof body?.effectiveFrom !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(body.effectiveFrom)) throw new BadRequestException('effectiveFrom must be YYYY-MM-DD');
    const effectiveTo = body?.effectiveTo == null ? null : String(body.effectiveTo);
    if (effectiveTo !== null && !/^\d{4}-\d{2}-\d{2}$/.test(effectiveTo)) throw new BadRequestException('effectiveTo must be YYYY-MM-DD');
    if (effectiveTo !== null && effectiveTo < body.effectiveFrom) throw new BadRequestException('effectiveTo must be on or after effectiveFrom');
    return this.db.withTenant(tenantId, async (c) => {
      const emp = await c.query('SELECT id FROM employees WHERE tenant_id=$1 AND id=$2', [tenantId, employeeId]);
      if (emp.rows.length === 0) throw new NotFoundException('employee not found');
      const r = await c.query(
        `INSERT INTO employee_fbp (tenant_id, employee_id, daily_paisa, effective_from, effective_to, created_by)
         VALUES ($1,$2,$3,$4,$5,$6) RETURNING id, daily_paisa, effective_from, effective_to, created_at`,
        [tenantId, employeeId, body.dailyPaise, body.effectiveFrom, effectiveTo, userId],
      );
      const x = r.rows[0];
      await writeAuditLog(c, {
        tenantId,
        actorId: userId,
        action: 'fbp.created',
        entity: 'fbp',
        entityId: x.id,
        after: { employeeId, dailyPaise: String(x.daily_paisa), effectiveFrom: x.effective_from, effectiveTo: x.effective_to ?? null },
      });
      return {
        id: x.id,
        dailyPaise: String(x.daily_paisa),
        effectiveFrom: x.effective_from,
        effectiveTo: x.effective_to ?? null,
        createdAt: x.created_at instanceof Date ? x.created_at.toISOString() : x.created_at,
      };
    });
  }


  async approveBankAccount(tenantId: string, employeeId: string, accountId: string, userId: string) {
    if (!isUuid(employeeId) || !isUuid(accountId)) throw new BadRequestException('id must be a uuid');
    return this.db.withTenant(tenantId, async (c) => {
      const row = await c.query(
        'SELECT id, created_by, status FROM employee_bank_accounts WHERE tenant_id=$1 AND employee_id=$2 AND id=$3',
        [tenantId, employeeId, accountId],
      );
      if (row.rows.length === 0) throw new NotFoundException('bank account not found');
      const account = row.rows[0];
      if (account.status !== 'PENDING_APPROVAL') {
        throw new BadRequestException(`bank account is not awaiting approval (current status: ${String(account.status)})`);
      }
      if (account.created_by === userId) {
        throw new BadRequestException('Maker-checker: the approver must be a different user from the creator.');
      }
      const updated = await c.query(
        `UPDATE employee_bank_accounts
            SET status='ACTIVE', approved_by=$3, valid_from=current_date
          WHERE tenant_id=$1 AND id=$2 AND status='PENDING_APPROVAL'
          RETURNING id, account_holder, account_number, ifsc, bank_name, is_primary, status, valid_from`,
        // The employee id was passed as $3 but never referenced in the
        // statement: Postgres cannot type an unused parameter, so every
        // approval failed with DB_42P18 and no bank account could ever be
        // activated - the employee could never be paid.
        [tenantId, accountId, userId],
      );
      if (updated.rows.length === 0) {
        // Concurrent approval won the race after our SELECT: fail inside this
        // transaction so no duplicate approval audit row is written.
        throw new BadRequestException('bank account is no longer awaiting approval');
      }
      await writeAuditLog(c, {
        tenantId,
        actorId: userId,
        action: 'bank_account.approved',
        entity: 'bank_account',
        entityId: accountId,
        after: { employeeId, status: 'ACTIVE' },
      });
      return maskBankRow(updated.rows[0]);
    });
  }
}

/**
 * The address as it goes into the database.
 *
 * An address that was never given - absent, null, or an empty string - is
 * SQL NULL and nothing else: the column holds an address or it holds
 * nothing, never a blank string that reads back as an address.
 */
function emailColumn(value: unknown): string | null {
  if (value === undefined || value === null) return null;
  const text = String(value).trim();
  return text.length === 0 ? null : text;
}

/**
 * The ONE filter on a company-defined field the list supports:
 * `?customField=vehicle_number:MH12AB1234`.
 *
 * The key and the value are handed to the database as PARAMETERS, never
 * pasted into the statement: a filter must not be a way to write SQL.
 */
function parseCustomFieldFilter(value: unknown): { key: string; value: string } | null {
  if (value === undefined || value === null || value === '') return null;
  const text = String(value);
  const at = text.indexOf(':');
  const key = at < 0 ? '' : text.slice(0, at).trim();
  const wanted = at < 0 ? '' : text.slice(at + 1).trim();
  if (key.length === 0) {
    throw new BadRequestException('customField must be written as key:value');
  }
  return { key, value: wanted };
}

/** A query flag, read the way the API reads every other flag. */
function isTrue(value: unknown): boolean {
  return value === true || value === 'true' || value === '1';
}

/** A bank account as the API may show it: the number is NEVER returned in full. */
function maskBankRow(row: any) {
  return {
    id: row.id,
    accountHolder: row.account_holder,
    accountNumberMasked: '****' + String(row.account_number ?? '').slice(-4),
    ifsc: row.ifsc,
    bankName: row.bank_name,
    isPrimary: row.is_primary,
    status: row.status,
    validFrom: row.valid_from ? String(row.valid_from) : null,
  };
}

function subtractDay(dateStr: string): string {
  const d = new Date(`${dateStr}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() - 1);
  return d.toISOString().slice(0, 10);
}
function addMonths(ym: string, n: number): string {
  const parts = ym.split('-').map(Number);
  const y = parts[0] ?? 0;
  const m = parts[1] ?? 1;
  const total = (y * 12 + (m - 1)) + n;
  const ny = Math.floor(total / 12);
  const nm = (total % 12) + 1;
  return `${ny.toString().padStart(4, '0')}-${nm.toString().padStart(2, '0')}`;
}

function computeLoanSchedule(principal: bigint, rateBps: number, count: number, firstMonth: string) {
  const rows: { no: number; dueDate: string; principal: bigint; interest: bigint; total: bigint }[] = [];
  let remaining = principal;
  if (rateBps === 0) {
    const base = principal / BigInt(count);
    const rem = principal % BigInt(count);
    for (let i = 1; i <= count; i++) {
      const p = base + (BigInt(i) <= rem ? 1n : 0n);
      const month = addMonths(firstMonth, i - 1);
      rows.push({ no: i, dueDate: `${month}-01`, principal: p, interest: 0n, total: p });
      remaining -= p;
    }
    return rows;
  }
  // monthly rate = rateBps / 120000
  // EMI = P * r * (1+r)^n / ((1+r)^n - 1), r = rateBps/120000
  // exact rational:
  const one = 120000n;
  // (1+r) = (120000+rateBps)/120000
  const a = one + BigInt(rateBps); // 120000 + bps
  // a^n and one^n
  let aPow = 1n;
  let onePow = 1n;
  for (let i = 0; i < count; i++) { aPow *= a; onePow *= one; }
  // numerator = P * rateBps * a^n ; denominator = 120000 * (a^n - 120000^n)
  const num = principal * BigInt(rateBps) * aPow;
  const den = one * (aPow - onePow);
  // rounded half up
  let emi = (num + den / 2n) / den;
  if (emi <= 0n) emi = principal / BigInt(count) + 1n;

  for (let i = 1; i <= count; i++) {
    const month = addMonths(firstMonth, i - 1);
    const interest = (remaining * BigInt(rateBps)) / 120000n; // floor
    let principalPart = emi - interest;
    if (i === count) {
      // settle remainder
      principalPart = remaining;
      const lastTotal = principalPart + interest;
      rows.push({ no: i, dueDate: `${month}-01`, principal: principalPart, interest, total: lastTotal });
      remaining = 0n;
    } else {
      if (principalPart > remaining) principalPart = remaining;
      if (principalPart < 0n) principalPart = 0n;
      rows.push({ no: i, dueDate: `${month}-01`, principal: principalPart, interest, total: principalPart + interest });
      remaining -= principalPart;
    }
  }
  return rows;
}
