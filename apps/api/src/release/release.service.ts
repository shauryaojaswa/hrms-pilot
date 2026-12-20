import { BadRequestException, Inject, Injectable, NotFoundException } from '@nestjs/common';
import { payslipFileName, renderPayslipHtml, renderPayslipPdf } from '@hrms/payslip';
import { DatabaseService } from '../db/database.service.js';
import { PayslipService } from '../payslips/payslip.service.js';
import { NotificationService } from '../notifications/notification.service.js';
import { buildAdapter, type DeliveryAdapter, type ReleaseAttachment } from './release-channel.js';
import type { TenantContext } from '../tenancy/tenant-context.js';

const MAX_ERROR = 1000;
const MAX_ATTEMPTS = 5;

@Injectable()
export class ReleaseService {
  constructor(
    @Inject(DatabaseService) private readonly db: DatabaseService,
    @Inject(PayslipService) private readonly payslips: PayslipService,
    @Inject(NotificationService) private readonly notifications: NotificationService,
  ) {}

  async release(context: TenantContext, runId: string, channel = 'EMAIL'): Promise<any> {
    const tenantId = context.tenantId;
    const run = await this.db.withTenant(tenantId, async (client) => {
      const r = await client.query<{ id: string; status: string }>(
        `SELECT id, status FROM payroll_runs WHERE tenant_id=$1 AND id=$2`,
        [tenantId, runId],
      );
      return r.rows[0];
    });
    if (!run) throw new NotFoundException('run not found');
    if (run.status !== 'LOCKED') throw new BadRequestException(`run is ${run.status}; only a LOCKED run can be released`);

    const existing = await this.db.withTenant(tenantId, async (client) => {
      const r = await client.query<{ id: string }>(
        `SELECT id FROM payroll_releases WHERE tenant_id=$1 AND run_id=$2`,
        [tenantId, runId],
      );
      return r.rows[0];
    });
    if (existing) {
      return this.status(context, runId);
    }

    const employees = await this.db.withTenant(tenantId, async (client) => {
      const r = await client.query<{ employee_id: string }>(
        `SELECT employee_id FROM payroll_statements WHERE tenant_id=$1 AND run_id=$2`,
        [tenantId, runId],
      );
      return r.rows.map((x) => x.employee_id);
    });

    const adapter: DeliveryAdapter = buildAdapter(channel);

    const releaseId = await this.db.withTenant(tenantId, async (client) => {
      const r = await client.query<{ id: string }>(
        `INSERT INTO payroll_releases (tenant_id, run_id, status, released_by) VALUES ($1,$2,'COMPLETED',$3) RETURNING id`,
        [tenantId, runId, context.userId ?? null],
      );
      return r.rows[0]!.id;
    });

    let anyFailed = false;
    for (const employeeId of employees) {
      let payslipHtml = '';
      let attachments: ReleaseAttachment[] = [];
      let recipient = '';
      let genError: string | null = null;
      try {
        const { model } = await this.payslips.build(context, employeeId, runId);
        payslipHtml = renderPayslipHtml(model);
        // The PDF travels with the mail: the body is the readable payslip,
        // the attachment is the file an employee keeps.
        attachments = [
          {
            filename: payslipFileName(model, 'pdf'),
            content: await renderPayslipPdf(model),
            contentType: 'application/pdf',
          },
        ];
        const emp = await this.db.withTenant(tenantId, async (client) => {
          const r = await client.query<{ personal: any; employee_code: string; email: string | null }>(
            `SELECT personal, employee_code FROM employees WHERE tenant_id=$1 AND id=$2`,
            [tenantId, employeeId],
          );
          return r.rows[0];
        });
        // The employee's own column first, then whatever the file brought, then the
    // employee code - which is not an address, but is better than nothing.
    recipient =
      emp?.email || (emp?.personal && (emp.personal.email || emp.personal.Email)) || emp?.employee_code || '';
      } catch (e) {
        genError = e instanceof Error ? e.message : String(e);
      }

      const deliveryId = await this.db.withTenant(tenantId, async (client) => {
        const r = await client.query<{ id: string }>(
          `INSERT INTO payroll_release_deliveries
             (tenant_id, release_id, run_id, employee_id, channel, status)
           VALUES ($1,$2,$3,$4,$5,'PENDING')
           ON CONFLICT (tenant_id, run_id, employee_id) DO NOTHING
           RETURNING id`,
          [tenantId, releaseId, runId, employeeId, channel],
        );
        if (r.rows[0]) return r.rows[0].id;
        const ex = await client.query<{ id: string }>(
          `SELECT id FROM payroll_release_deliveries WHERE tenant_id=$1 AND run_id=$2 AND employee_id=$3`,
          [tenantId, runId, employeeId],
        );
        return ex.rows[0]?.id;
      });

      if (genError) {
        anyFailed = true;
        await this.db.withTenant(tenantId, async (client) => {
          await client.query(
            `UPDATE payroll_release_deliveries SET status='FAILED', last_error=$3, failed_at=now(), attempts=0 WHERE tenant_id=$1 AND id=$2`,
            [tenantId, deliveryId, genError!.slice(0, MAX_ERROR)],
          );
        });
        continue;
      }

      try {
        await this.notifications.queue(tenantId, {
          channel: 'EMAIL',
          recipient: recipient || 'unknown',
          subject: `Payslip`,
          body: payslipHtml,
          idempotencyKey: `release:${runId}:${employeeId}:notif`,
        });
      } catch {
        // ignore
      }

      try {
        await adapter.send({
          tenantId,
          employeeId,
          runId,
          recipient,
          subject: 'Payslip',
          body: payslipHtml,
          attachments,
          channel: channel as any,
        });
        await this.db.withTenant(tenantId, async (client) => {
          await client.query(
            `UPDATE payroll_release_deliveries SET status='SENT', sent_at=now(), attempts=attempts+1, last_error=NULL WHERE tenant_id=$1 AND id=$2`,
            [tenantId, deliveryId],
          );
        });
      } catch (e) {
        anyFailed = true;
        const text = e instanceof Error ? e.message : String(e);
        await this.db.withTenant(tenantId, async (client) => {
          await client.query(
            `UPDATE payroll_release_deliveries SET status='FAILED', last_error=$3, failed_at=now(), attempts=attempts+1 WHERE tenant_id=$1 AND id=$2`,
            [tenantId, deliveryId, text.slice(0, MAX_ERROR)],
          );
        });
      }
    }

    await this.db.withTenant(tenantId, async (client) => {
      await client.query(
        `UPDATE payroll_runs SET status='PUBLISHED' WHERE tenant_id=$1 AND id=$2`,
        [tenantId, runId],
      );
    });

    if (anyFailed) {
      await this.db.withTenant(tenantId, async (client) => {
        await client.query(`UPDATE payroll_releases SET status='PARTIAL' WHERE tenant_id=$1 AND run_id=$2`, [tenantId, runId]);
      });
    }

    return this.status(context, runId);
  }

  async status(context: TenantContext, runId: string): Promise<any> {
    const tenantId = context.tenantId;
    const release = await this.db.withTenant(tenantId, async (client) => {
      const r = await client.query<any>(
        `SELECT * FROM payroll_releases WHERE tenant_id=$1 AND run_id=$2`,
        [tenantId, runId],
      );
      return r.rows[0] ?? null;
    });
    if (!release) throw new NotFoundException('release not found');
    const deliveries = await this.db.withTenant(tenantId, async (client) => {
      const r = await client.query<any>(
        `SELECT id, employee_id, channel, status, attempts, last_error, queued_at, sent_at, failed_at, dead_lettered_at
           FROM payroll_release_deliveries WHERE tenant_id=$1 AND run_id=$2 ORDER BY queued_at, id`,
        [tenantId, runId],
      );
      return r.rows;
    });
    return { release, deliveries };
  }

  async retry(context: TenantContext, runId: string, deliveryId?: string): Promise<any> {
    const tenantId = context.tenantId;
    const rows = await this.db.withTenant(tenantId, async (client) => {
      let q = `SELECT id, employee_id, channel, status, attempts, last_error FROM payroll_release_deliveries WHERE tenant_id=$1 AND run_id=$2 AND status IN ('FAILED')`;
      const params: any[] = [tenantId, runId];
      if (deliveryId) {
        q += ` AND id=$3`;
        params.push(deliveryId);
      }
      const r = await client.query<any>(q, params);
      return r.rows;
    });

    for (const row of rows) {
      const channel = row.channel;
      const ad = buildAdapter(channel);
      let html = '';
      let attachments: ReleaseAttachment[] = [];
      let recipient = '';
      try {
        const { model } = await this.payslips.build(context, row.employee_id, runId);
        html = renderPayslipHtml(model);
        attachments = [
          {
            filename: payslipFileName(model, 'pdf'),
            content: await renderPayslipPdf(model),
            contentType: 'application/pdf',
          },
        ];
        const emp = await this.db.withTenant(tenantId, async (client) => {
          const r = await client.query<{ personal: any; employee_code: string; email: string | null }>(
            `SELECT personal, employee_code, email FROM employees WHERE tenant_id=$1 AND id=$2`,
            [tenantId, row.employee_id],
          );
          return r.rows[0];
        });
        // The employee's own column first, then whatever the file brought, then the
    // employee code - which is not an address, but is better than nothing.
    recipient =
      emp?.email || (emp?.personal && (emp.personal.email || emp.personal.Email)) || emp?.employee_code || '';
      } catch (e) {
        const text = e instanceof Error ? e.message : String(e);
        await this.markFailed(tenantId, row.id, text, row.attempts + 1, false);
        continue;
      }
      const attempts = row.attempts + 1;
      try {
        await ad.send({
          tenantId,
          employeeId: row.employee_id,
          runId,
          recipient,
          subject: 'Payslip',
          body: html,
          attachments,
          channel,
        });
        await this.db.withTenant(tenantId, async (client) => {
          await client.query(
            `UPDATE payroll_release_deliveries SET status='SENT', sent_at=now(), attempts=$3, last_error=NULL WHERE tenant_id=$1 AND id=$2`,
            [tenantId, row.id, attempts],
          );
        });
      } catch (e) {
        const text = e instanceof Error ? e.message : String(e);
        const dead = attempts >= MAX_ATTEMPTS;
        await this.markFailed(tenantId, row.id, text, attempts, dead, row.employee_id, channel, runId);
      }
    }
    return this.status(context, runId);
  }

  private async markFailed(tenantId: string, deliveryId: string, error: string, attempts: number, dead: boolean, employeeId?: string, channel?: string, runId?: string) {
    await this.db.withTenant(tenantId, async (client) => {
      if (dead) {
        await client.query(
          `UPDATE payroll_release_deliveries SET status='DEAD_LETTERED', last_error=$3, failed_at=now(), attempts=$4, dead_lettered_at=now() WHERE tenant_id=$1 AND id=$2`,
          [tenantId, deliveryId, error.slice(0, MAX_ERROR), attempts],
        );
        if (employeeId && channel && runId) {
          await client.query(
            `INSERT INTO payroll_release_delivery_dead_letters (tenant_id, delivery_id, run_id, employee_id, channel, attempts, last_error)
             VALUES ($1,$2,$3,$4,$5,$6,$7)`,
            [tenantId, deliveryId, runId, employeeId, channel, attempts, error.slice(0, MAX_ERROR)],
          );
        }
      } else {
        await client.query(
          `UPDATE payroll_release_deliveries SET status='FAILED', last_error=$3, failed_at=now(), attempts=$4 WHERE tenant_id=$1 AND id=$2`,
          [tenantId, deliveryId, error.slice(0, MAX_ERROR), attempts],
        );
      }
    });
  }
}
