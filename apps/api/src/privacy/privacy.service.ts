import { BadRequestException, Inject, Injectable, NotFoundException } from '@nestjs/common';
import type pg from 'pg';
import { isUuid } from '../common/validation.js';
import { DatabaseService } from '../db/database.service.js';
import type { TenantContext } from '../tenancy/tenant-context.js';

const PURPOSES = ['payroll processing', 'attendance processing', 'biometric data'];

@Injectable()
export class PrivacyService {
  constructor(@Inject(DatabaseService) private readonly db: DatabaseService) {}

  // ── Notices ────────────────────────────────────────────────────────────────
  async listNotices(context: TenantContext): Promise<unknown> {
    return this.db.withTenant(context.tenantId, async (client) => {
      const r = await client.query(
        `SELECT id, tenant_id, version, text, effective_from, published_by, published_at
           FROM privacy_notices WHERE tenant_id = $1 ORDER BY version`,
        [context.tenantId],
      );
      return { items: r.rows };
    });
  }

  async createNotice(context: TenantContext, body: any): Promise<unknown> {
    const version = Number(body?.version);
    if (!Number.isInteger(version) || version <= 0) throw new BadRequestException('version must be a positive integer');
    const text = typeof body?.text === 'string' ? body.text.trim() : '';
    if (text.length === 0) throw new BadRequestException('text is required');
    const effectiveFrom = body?.effectiveFrom;
    if (typeof effectiveFrom !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(effectiveFrom)) {
      throw new BadRequestException('effectiveFrom must be YYYY-MM-DD');
    }
    return this.db.withTenant(context.tenantId, async (client) => {
      const r = await client.query(
        `INSERT INTO privacy_notices (tenant_id, version, text, effective_from, published_by)
         VALUES ($1,$2,$3,$4,$5) RETURNING id, tenant_id, version, text, effective_from, published_by, published_at`,
        [context.tenantId, version, text, effectiveFrom, context.userId],
      );
      await this.audit(client, context, 'privacy.notice.published', r.rows[0].id, { version });
      return r.rows[0];
    });
  }

  // ── Consents ───────────────────────────────────────────────────────────────
  async recordConsent(context: TenantContext, body: any): Promise<unknown> {
    if (!isUuid(body?.employeeId)) throw new BadRequestException('employeeId must be a uuid');
    if (!isUuid(body?.noticeId)) throw new BadRequestException('noticeId must be a uuid');
    const purpose = typeof body?.purpose === 'string' ? body.purpose.trim() : '';
    if (purpose.length === 0) throw new BadRequestException('purpose is required');
    const noticeVersion = Number(body?.noticeVersion);
    if (!Number.isInteger(noticeVersion) || noticeVersion <= 0) {
      throw new BadRequestException('noticeVersion must be a positive integer');
    }
    const method = typeof body?.method === 'string' ? body.method.trim() : null;
    return this.db.withTenant(context.tenantId, async (client) => {
      // notice must exist in tenant
      const n = await client.query(`SELECT id FROM privacy_notices WHERE tenant_id = $1 AND id = $2`, [context.tenantId, body.noticeId]);
      if (n.rows.length === 0) throw new NotFoundException('notice not found');
      const r = await client.query(
        `INSERT INTO privacy_consents (tenant_id, employee_id, purpose, notice_id, notice_version, recorded_by, method)
         VALUES ($1,$2,$3,$4,$5,$6,$7) RETURNING *`,
        [context.tenantId, body.employeeId, purpose, body.noticeId, noticeVersion, context.userId, method],
      );
      await this.audit(client, context, 'privacy.consent.recorded', r.rows[0].id, {
        employeeId: body.employeeId, purpose, noticeVersion,
      });
      return r.rows[0];
    });
  }

  async listConsents(context: TenantContext, employeeId?: string): Promise<unknown> {
    if (employeeId && !isUuid(employeeId)) throw new BadRequestException('employeeId must be a uuid');
    return this.db.withTenant(context.tenantId, async (client) => {
      const params: unknown[] = [context.tenantId];
      let q = `SELECT c.*, w.id AS withdrawal_id, w.withdrawn_at, w.reason AS withdrawal_reason, w.effect AS withdrawal_effect
                 FROM privacy_consents c
                 LEFT JOIN privacy_consent_withdrawals w ON w.tenant_id = c.tenant_id AND w.consent_id = c.id
                WHERE c.tenant_id = $1`;
      if (employeeId) { q += ` AND c.employee_id = $2`; params.push(employeeId); }
      q += ` ORDER BY c.recorded_at DESC`;
      const r = await client.query(q, params);
      return { items: r.rows, purposes: PURPOSES };
    });
  }

  async withdrawConsent(context: TenantContext, body: any): Promise<unknown> {
    if (!isUuid(body?.consentId)) throw new BadRequestException('consentId must be a uuid');
    const reason = typeof body?.reason === 'string' ? body.reason.trim() : '';
    if (reason.length === 0) throw new BadRequestException('reason is required');
    const effect = typeof body?.effect === 'string' ? body.effect.trim() : '';
    if (effect.length === 0) throw new BadRequestException('effect is required');
    return this.db.withTenant(context.tenantId, async (client) => {
      const c = await client.query(`SELECT id FROM privacy_consents WHERE tenant_id = $1 AND id = $2`, [context.tenantId, body.consentId]);
      if (c.rows.length === 0) throw new NotFoundException('consent not found');
      const r = await client.query(
        `INSERT INTO privacy_consent_withdrawals (tenant_id, consent_id, withdrawn_by, reason, effect)
         VALUES ($1,$2,$3,$4,$5) RETURNING *`,
        [context.tenantId, body.consentId, context.userId, reason, effect],
      );
      await this.audit(client, context, 'privacy.consent.withdrawn', body.consentId, { reason, effect });
      return r.rows[0];
    });
  }

  // ── Requests ───────────────────────────────────────────────────────────────
  async createRequest(context: TenantContext, body: any): Promise<unknown> {
    if (!isUuid(body?.employeeId)) throw new BadRequestException('employeeId must be a uuid');
    const type = body?.requestType;
    if (type !== 'ACCESS' && type !== 'ERASURE') throw new BadRequestException('requestType must be ACCESS or ERASURE');
    return this.db.withTenant(context.tenantId, async (client) => {
      const r = await client.query(
        `INSERT INTO privacy_requests (tenant_id, employee_id, request_type, requested_by, owner_id)
         VALUES ($1,$2,$3,$4,$5) RETURNING *`,
        [context.tenantId, body.employeeId, type, context.userId, body.ownerId ?? context.userId],
      );
      await this.audit(client, context, 'privacy.request.raised', r.rows[0].id, { type });
      return r.rows[0];
    });
  }

  async listRequests(context: TenantContext): Promise<unknown> {
    return this.db.withTenant(context.tenantId, async (client) => {
      const r = await client.query(
        `SELECT * FROM privacy_requests WHERE tenant_id = $1 ORDER BY requested_at DESC`,
        [context.tenantId],
      );
      return { items: r.rows };
    });
  }

  async resolveRequest(context: TenantContext, id: string, body: any): Promise<unknown> {
    if (!isUuid(id)) throw new BadRequestException('id must be a uuid');
    const status = body?.status;
    if (!['COMPLETED', 'REFUSED', 'IN_PROGRESS'].includes(status)) {
      throw new BadRequestException('status must be IN_PROGRESS, COMPLETED or REFUSED');
    }
    return this.db.withTenant(context.tenantId, async (client) => {
      const q = await client.query(`SELECT * FROM privacy_requests WHERE tenant_id = $1 AND id = $2 FOR UPDATE`, [context.tenantId, id]);
      const req = q.rows[0];
      if (!req) throw new NotFoundException('request not found');

      let resolution: any = body?.resolution ?? null;

      if (status === 'COMPLETED' && req.request_type === 'ERASURE') {
        const purged = await client.query<{ privacy_purge_employee_biometric: number }>(
          `SELECT privacy_purge_employee_biometric($1,$2) AS privacy_purge_employee_biometric`,
          [context.tenantId, req.employee_id],
        );
        const erasedCount = purged.rows[0]?.privacy_purge_employee_biometric ?? 0;
        resolution = {
          erased: [`biometric punches: ${erasedCount} row(s) from attendance_punches`],
          kept: [
            'payroll statements and payroll lines (statutory tax records)',
            'employee identity record (statutory identity)',
            'attendance day summaries (payroll-relevant)',
            'bank account versions (masked; needed for reconciliation/audit)',
          ],
          reason: 'Payroll and attendance records must be retained for 8 years from the end of the financial year under the Companies Act 2013 / Income-tax Act 1961 books-and-records rules; they cannot be erased under the DPDP Act 2023.',
          law: 'Digital Personal Data Protection Act 2023 (erasure right subject to statutory retention) + Companies Act 2013 / Income-tax Act 1961 (8-year books and records retention floor)',
        };
      }

      if (status === 'REFUSED') {
        if (!resolution || typeof resolution.reason !== 'string' || resolution.reason.trim().length === 0) {
          // default refusal reason for erasure of statutory records
          resolution = {
            erased: [],
            kept: ['payroll statements and payroll lines (statutory tax records)'],
            reason: 'Refused: payroll and attendance records must be retained for 8 years from the end of the financial year under the Companies Act 2013 / Income-tax Act 1961 books-and-records rules.',
            law: 'Digital Personal Data Protection Act 2023 + Companies Act 2013 / Income-tax Act 1961 (8-year retention floor)',
          };
        }
      }

      await client.query(
        `UPDATE privacy_requests SET status = $3, resolved_at = CASE WHEN $3 IN ('COMPLETED','REFUSED') THEN now() ELSE resolved_at END, resolution = $4::jsonb, owner_id = COALESCE(owner_id, $5)
         WHERE tenant_id = $1 AND id = $2`,
        [context.tenantId, id, status, resolution ? JSON.stringify(resolution) : null, context.userId],
      );
      await this.audit(client, context, 'privacy.request.resolved', id, { status });
      const r = await client.query(`SELECT * FROM privacy_requests WHERE tenant_id = $1 AND id = $2`, [context.tenantId, id]);
      return r.rows[0];
    });
  }

  // ── Hold (access answer) ───────────────────────────────────────────────────
  async hold(context: TenantContext, employeeId: string): Promise<unknown> {
    if (!isUuid(employeeId)) throw new BadRequestException('id must be a uuid');
    return this.db.withTenant(context.tenantId, async (client) => {
      const emp = await client.query(`SELECT * FROM employees WHERE tenant_id = $1 AND id = $2`, [context.tenantId, employeeId]);
      if (emp.rows.length === 0) throw new NotFoundException('employee not found');
      const salaryVersions = await client.query(`SELECT * FROM employee_salary_versions WHERE tenant_id = $1 AND employee_id = $2`, [context.tenantId, employeeId]);
      const attendanceDays = await client.query(`SELECT count(*)::int AS n FROM attendance_days WHERE tenant_id = $1 AND employee_id = $2`, [context.tenantId, employeeId]);
      const punches = await client.query(`SELECT count(*)::int AS n FROM attendance_punches WHERE tenant_id = $1 AND employee_id = $2`, [context.tenantId, employeeId]);
      const ba = await client.query(`SELECT id, employee_id, ifsc, status, valid_from, valid_to FROM employee_bank_accounts WHERE tenant_id = $1 AND employee_id = $2`, [context.tenantId, employeeId]);
      const statements = await client.query(`SELECT run_id, gross_paisa, net_paisa, deductions_paisa FROM payroll_statements WHERE tenant_id = $1 AND employee_id = $2`, [context.tenantId, employeeId]);
      const consents = await client.query(`SELECT * FROM privacy_consents WHERE tenant_id = $1 AND employee_id = $2`, [context.tenantId, employeeId]);
      return {
        employee: emp.rows[0],
        salaryVersions: salaryVersions.rows,
        attendanceDaysCount: attendanceDays.rows[0]?.n ?? 0,
        punchesCount: punches.rows[0]?.n ?? 0,
        bankAccounts: ba.rows,
        payrollStatements: statements.rows,
        consents: consents.rows,
        purposes: PURPOSES,
      };
    });
  }

  private async audit(client: pg.PoolClient, context: TenantContext, action: string, entityId: string, after: Record<string, unknown>): Promise<void> {
    await client.query(
      `INSERT INTO audit_log (tenant_id, actor_id, action, entity, entity_id, after)
       VALUES ($1, $2, $3, 'privacy', $4, $5::jsonb)`,
      [context.tenantId, context.userId, action, entityId, JSON.stringify(after)],
    );
  }
}