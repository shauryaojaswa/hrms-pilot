import { BadRequestException, Inject, Injectable, NotFoundException } from '@nestjs/common';
import type pg from 'pg';
import { DatabaseService } from '../db/database.service.js';

import { ValidationError, isUuid, isDateString } from '../common/validation.js';

import {
  filterStatutoryFlags,
  maskAccountNumber,
  validateSalaryVersionBody,
} from './employees.validation.js';



@Injectable()
export class EmployeesService {
  constructor(@Inject(DatabaseService) private readonly db: DatabaseService) {}

  async list(tenantId: string, q: any) {
    const search = (q?.search ?? '').toString().trim();
    const status = q?.status;
    const locationId = q?.locationId;
    const page = Math.max(1, Number(q?.page) || 1);
    const pageSize = Math.min(200, Math.max(1, Number(q?.pageSize) || 50));
    const offset = (page - 1) * pageSize;
    return this.db.withTenant(tenantId, async (c) => {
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
      const countRes = await c.query(`SELECT count(*)::int AS c FROM employees e ${where}`, params);
      const total = countRes.rows[0].c;
      params.push(pageSize, offset);
      const rows = await c.query(
        `SELECT e.* FROM employees e ${where} ORDER BY e.created_at DESC LIMIT $${params.length-1} OFFSET $${params.length}`,
        params,
      );
      // One query for the whole page — never one per row. A 50-row page used to
      // cost 52 round trips, which is what made the list crawl under load.
      const items = await this.mapEmployees(c, tenantId, rows.rows);
      return { items, total, page, pageSize };
    });
  }

  /** Map a page of employees with ONE extra query for their bank accounts. */
  private async mapEmployees(c: pg.PoolClient, tenantId: string, rows: any[]) {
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
      dateOfBirth: row.date_of_birth,
      gender: row.gender,
      dateOfJoining: row.date_of_joining,
      dateOfExit: row.date_of_exit ?? undefined,
      status: row.status,
      locationId: row.location_id,
      departmentId: row.department_id ?? undefined,
      designationId: row.designation_id ?? undefined,
      statutoryFlags: row.statutory_flags ?? {},
      bankAccounts: byEmployee.get(row.id) ?? [],
      ctcPaise: ctcByEmployee.get(row.id) ?? null,
    }));
  }

  async create(tenantId: string, body: any) {
    this.validateEmployee(body, true);
    return this.db.withTenant(tenantId, async (c) => {
      const r = await c.query(
        `INSERT INTO employees (tenant_id, employee_code, full_name, date_of_birth, gender, date_of_joining, date_of_exit, status, location_id, department_id, designation_id, pan, uan, esic_ip_number, aadhaar_ref, statutory_flags, personal)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16::jsonb,$17::jsonb) RETURNING *`,
        [
          tenantId,
          body.employeeCode,
          body.fullName,
          body.dateOfBirth,
          body.gender,
          body.dateOfJoining,
          body.dateOfExit ?? null,
          body.status ?? 'DRAFT',
          body.locationId,
          body.departmentId ?? null,
          body.designationId ?? null,
          body.pan ?? null,
          body.uan ?? null,
          body.esicIpNumber ?? null,
          body.aadhaarRef ?? null,
          JSON.stringify(filterStatutoryFlags(body.statutoryFlags ?? {})),
          JSON.stringify(body.personal ?? {}),
        ],
      );
      const emp = r.rows[0];
      // bank accounts
      if (Array.isArray(body.bankAccounts)) {
        for (const ba of body.bankAccounts) {
          await c.query(
            `INSERT INTO employee_bank_accounts (tenant_id, employee_id, account_holder, account_number, ifsc, bank_name, is_primary, status)
             VALUES ($1,$2,$3,$4,$5,$6,$7,$8)`,
            [tenantId, emp.id, ba.accountHolder, ba.accountNumber, ba.ifsc, ba.bankName ?? null, ba.isPrimary ?? true, ba.status ?? 'PENDING_APPROVAL'],
          );
        }
      }
      return this.mapEmployee(c, tenantId, emp);
    });
  }

  async get(tenantId: string, id: string) {
    if (!isUuid(id)) throw new BadRequestException('id must be a uuid');
    return this.db.withTenant(tenantId, async (c) => {
      const r = await c.query('SELECT * FROM employees WHERE tenant_id=$1 AND id=$2', [tenantId, id]);
      if (r.rows.length === 0) throw new NotFoundException('employee not found');
      return this.mapEmployee(c, tenantId, r.rows[0]);
    });
  }

  async patch(tenantId: string, id: string, body: any) {
    if (!isUuid(id)) throw new BadRequestException('id must be a uuid');
    this.validateEmployee(body, false);
    return this.db.withTenant(tenantId, async (c) => {
      const existing = await c.query('SELECT * FROM employees WHERE tenant_id=$1 AND id=$2', [tenantId, id]);
      if (existing.rows.length === 0) throw new NotFoundException('employee not found');
      const old = existing.rows[0];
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
      if (body.dateOfBirth !== undefined) set('date_of_birth', body.dateOfBirth);
      if (body.gender !== undefined) set('gender', body.gender);
      if (body.dateOfJoining !== undefined) set('date_of_joining', body.dateOfJoining);
      if (body.dateOfExit !== undefined) set('date_of_exit', body.dateOfExit);
      if (body.status !== undefined) set('status', body.status);
      if (body.locationId !== undefined) set('location_id', body.locationId);
      if (body.departmentId !== undefined) set('department_id', body.departmentId);
      if (body.designationId !== undefined) set('designation_id', body.designationId);
      if (body.pan !== undefined) set('pan', body.pan);
      if (body.uan !== undefined) set('uan', body.uan);
      if (body.esicIpNumber !== undefined) set('esic_ip_number', body.esicIpNumber);
      if (body.aadhaarRef !== undefined) set('aadhaar_ref', body.aadhaarRef);
      if (body.statutoryFlags !== undefined) set('statutory_flags', JSON.stringify(filterStatutoryFlags(body.statutoryFlags)));
      if (body.personal !== undefined) set('personal', JSON.stringify(body.personal));
      if (fields.length > 0) {
        vals.push(tenantId, id);
        await c.query(`UPDATE employees SET ${fields.join(',')} WHERE tenant_id=$${i} AND id=$${i+1}`, vals);
      }
      // bank accounts update not supported beyond create
      const r = await c.query('SELECT * FROM employees WHERE tenant_id=$1 AND id=$2', [tenantId, id]);
      return this.mapEmployee(c, tenantId, r.rows[0]);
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
      const emp = await c.query('SELECT id FROM employees WHERE tenant_id=$1 AND id=$2', [tenantId, employeeId]);
      if (emp.rows.length === 0) throw new NotFoundException('employee not found');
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
        'SELECT id, valid_from, valid_to FROM employee_salary_versions WHERE tenant_id=$1 AND employee_id=$2 AND valid_to IS NULL ORDER BY valid_from DESC LIMIT 1',
        [tenantId, employeeId],
      );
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

  private validateEmployee(body: any, required: boolean) {
    if (!body || typeof body !== 'object' || Array.isArray(body)) throw new ValidationError('body must be an object');
    if (required) {
      if (typeof body.employeeCode !== 'string' || body.employeeCode.trim().length === 0) throw new ValidationError('employeeCode is required');
      if (typeof body.fullName !== 'string' || body.fullName.trim().length === 0) throw new ValidationError('fullName is required');
      if (!isDateString(body.dateOfBirth)) throw new ValidationError('dateOfBirth must be a YYYY-MM-DD date');
      if (!['MALE','FEMALE','OTHER'].includes(body.gender)) throw new ValidationError('gender invalid');
      if (!isDateString(body.dateOfJoining)) throw new ValidationError('dateOfJoining must be a YYYY-MM-DD date');
      if (!isUuid(body.locationId)) throw new ValidationError('locationId must be a uuid');
    } else {
      if (body.employeeCode !== undefined && (typeof body.employeeCode !== 'string' || body.employeeCode.trim().length === 0)) throw new ValidationError('employeeCode invalid');
      if (body.fullName !== undefined && (typeof body.fullName !== 'string' || body.fullName.trim().length === 0)) throw new ValidationError('fullName invalid');
      if (body.dateOfBirth !== undefined && !isDateString(body.dateOfBirth)) throw new ValidationError('dateOfBirth invalid');
      if (body.gender !== undefined && !['MALE','FEMALE','OTHER'].includes(body.gender)) throw new ValidationError('gender invalid');
      if (body.dateOfJoining !== undefined && !isDateString(body.dateOfJoining)) throw new ValidationError('dateOfJoining invalid');
      if (body.locationId !== undefined && !isUuid(body.locationId)) throw new ValidationError('locationId invalid');
      if (body.departmentId !== undefined && body.departmentId !== null && !isUuid(body.departmentId)) throw new ValidationError('departmentId invalid');
      if (body.designationId !== undefined && body.designationId !== null && !isUuid(body.designationId)) throw new ValidationError('designationId invalid');
      if (body.dateOfExit !== undefined && body.dateOfExit !== null && !isDateString(body.dateOfExit)) throw new ValidationError('dateOfExit invalid');
      if (body.status !== undefined && !['DRAFT','ACTIVE','NOTICE','EXITED'].includes(body.status)) throw new ValidationError('status invalid');
    }
    if (body.statutoryFlags !== undefined) filterStatutoryFlags(body.statutoryFlags);
    if (body.bankAccounts !== undefined && !Array.isArray(body.bankAccounts)) throw new ValidationError('bankAccounts must be an array');
  }

  private async mapEmployee(c: pg.PoolClient, tenantId: string, r: any) {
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
      dateOfBirth: r.date_of_birth,
      gender: r.gender,
      dateOfJoining: r.date_of_joining,
      dateOfExit: r.date_of_exit ?? undefined,
      status: r.status,
      locationId: r.location_id,
      departmentId: r.department_id ?? undefined,
      designationId: r.designation_id ?? undefined,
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
    if (!/^\d{6,25}$/.test(number)) throw new BadRequestException('accountNumber must be 6-25 digits');
    if (!/^[A-Z]{4}0[A-Z0-9]{6}$/.test(ifsc)) throw new BadRequestException('ifsc must look like HDFC0001234');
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
      return maskBankRow(inserted.rows[0]);
    });
  }

  /**
   * Approve a bank account. Maker-checker: the approver must not be the creator.
   */
  async approveBankAccount(tenantId: string, employeeId: string, accountId: string, userId: string) {
    if (!isUuid(employeeId) || !isUuid(accountId)) throw new BadRequestException('id must be a uuid');
    return this.db.withTenant(tenantId, async (c) => {
      const row = await c.query(
        'SELECT id, created_by, status FROM employee_bank_accounts WHERE tenant_id=$1 AND employee_id=$2 AND id=$3',
        [tenantId, employeeId, accountId],
      );
      if (row.rows.length === 0) throw new NotFoundException('bank account not found');
      const account = row.rows[0];
      if (account.created_by === userId) {
        throw new BadRequestException('Maker-checker: the approver must be a different user from the creator.');
      }
      const updated = await c.query(
        `UPDATE employee_bank_accounts
            SET status='ACTIVE', approved_by=$3, valid_from=current_date
          WHERE tenant_id=$1 AND id=$2
          RETURNING id, account_holder, account_number, ifsc, bank_name, is_primary, status, valid_from`,
        // The employee id was passed as $3 but never referenced in the
        // statement: Postgres cannot type an unused parameter, so every
        // approval failed with DB_42P18 and no bank account could ever be
        // activated - the employee could never be paid.
        [tenantId, accountId, userId],
      );
      return maskBankRow(updated.rows[0]);
    });
  }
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