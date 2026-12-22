import { BadRequestException, Inject, Injectable, NotFoundException, ServiceUnavailableException } from '@nestjs/common';
import { payslipFileName, renderPayslipHtml, renderPayslipPdf } from '@hrms/payslip';
import { DatabaseService } from '../db/database.service.js';
import { PayslipService } from '../payslips/payslip.service.js';
import { NotificationService } from '../notifications/notification.service.js';
import { NotificationDispatcher } from '../notifications/notification-dispatcher.js';
import { formatDay } from '../notifications/notification-text.js';
import {
  buildAdapter,
  normalizeChannel,
  type DeliveryAdapter,
  type DeliveryChannel,
  type ReleaseAttachment,
} from './release-channel.js';
import { DeliveryConfigurationError, UnknownDeliveryChannelError } from './delivery-errors.js';
import { writeAuditLog } from '../audit/audit-log.js';
import type { TenantContext } from '../tenancy/tenant-context.js';

const MAX_ERROR = 1000;
const MAX_ATTEMPTS = 5;

@Injectable()
export class ReleaseService {
  constructor(
    @Inject(DatabaseService) private readonly db: DatabaseService,
    @Inject(PayslipService) private readonly payslips: PayslipService,
    @Inject(NotificationService) private readonly notifications: NotificationService,
    @Inject(NotificationDispatcher) private readonly dispatcher: NotificationDispatcher,
  ) {}

  /**
   * Deliver the payslips of a run - all of them, or a named few.
   *
   * The call is naturally idempotent: it creates the release and the delivery
   * rows it does not have, and it SENDS only what has not been sent - never a
   * payslip twice, never one that is held, and (when `employeeIds` names a
   * subset) never one outside the subset. "Publish selected" and "publish
   * all" are the same call with and without a selection, and a retried call
   * continues where the last one stopped.
   */
  async release(context: TenantContext, runId: string, channel = 'EMAIL', employeeIds?: string[]): Promise<any> {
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

    const employees = await this.db.withTenant(tenantId, async (client) => {
      const r = await client.query<{ employee_id: string }>(
        `SELECT employee_id FROM payroll_statements WHERE tenant_id=$1 AND run_id=$2`,
        [tenantId, runId],
      );
      return r.rows.map((x) => x.employee_id);
    });

    // A selection is a SET: the order a caller happens to send is not part of
    // what it means, and a replay of the same set must be the same request.
    const selected = employeeIds ? new Set(employeeIds.map(String)) : null;
    if (selected) {
      const unknown = [...selected].filter((id) => !employees.includes(id));
      if (unknown.length > 0) {
        throw new BadRequestException(
          `these employees have no statement in this run: ${unknown.join(', ')}`,
        );
      }
    }

    // The channel is resolved BEFORE anything is written.
    //
    // A channel that cannot deliver - a mail server that is not configured, a
    // document store that is not configured, a bucket that is not configured
    // - REFUSES here, and the refusal stops the release before a single row
    // is written. The alternative is what this code used to do: fall back to
    // another channel, write the payslip somewhere nobody reads it, and
    // report every delivery as SENT.
    const channelName = normalizeChannel(channel);
    const adapter: DeliveryAdapter = this.adapterFor(channelName);

    const releaseId = await this.db.withTenant(tenantId, async (client) => {
      const r = await client.query<{ id: string }>(
        `INSERT INTO payroll_releases (tenant_id, run_id, status, released_by) VALUES ($1,$2,'COMPLETED',$3)
         ON CONFLICT (tenant_id, run_id) DO UPDATE SET run_id = EXCLUDED.run_id
         RETURNING id`,
        [tenantId, runId, context.userId ?? null],
      );
      return r.rows[0]!.id;
    });

    let anyFailed = false;
    let sentCount = 0;
    let heldCount = 0;
    for (const employeeId of employees) {
      const delivery = await this.db.withTenant(tenantId, async (client) => {
        const r = await client.query<{ id: string; status: string; held: boolean }>(
          `INSERT INTO payroll_release_deliveries
             (tenant_id, release_id, run_id, employee_id, channel, status)
           VALUES ($1,$2,$3,$4,$5,'PENDING')
           ON CONFLICT (tenant_id, run_id, employee_id) DO UPDATE SET run_id = EXCLUDED.run_id
           RETURNING id, status, held`,
          [tenantId, releaseId, runId, employeeId, channelName],
        );
        return r.rows[0]!;
      });

      // Three reasons not to deliver this one - checked BEFORE the payslip is
      // built, because "publish selected" must not build the payslips it is
      // deliberately not publishing. It is HELD (kept back on purpose, with a
      // reason); it is outside the selection (the rest go another day); or it
      // has already been SENT, because a payslip never goes out twice.
      if (delivery.held) {
        heldCount += 1;
        continue;
      }
      if (selected && !selected.has(employeeId)) continue;
      if (delivery.status === 'SENT') continue;
      const deliveryId = delivery.id;

      let payslipHtml = '';
      let attachments: ReleaseAttachment[] = [];
      let recipient = '';
      let genError: string | null = null;
      // What the "your payslip is out" message needs. Kept out of the try's
      // scope because that message is sent AFTER the payslip is delivered, not
      // while it is being built.
      let employeeName = '';
      let periodLabel = '';
      let netPayPaise: string | null = null;
      try {
        const { model } = await this.payslips.build(context, employeeId, runId);
        employeeName = model.employee.fullName;
        periodLabel = model.period.label;
        netPayPaise = model.totals.netPaise.toString();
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
          channel: channelName as DeliveryChannel,
        });
        await this.db.withTenant(tenantId, async (client) => {
          await client.query(
            `UPDATE payroll_release_deliveries SET status='SENT', sent_at=now(), attempts=attempts+1, last_error=NULL WHERE tenant_id=$1 AND id=$2`,
            [tenantId, deliveryId],
          );
        });
        sentCount += 1;

        // Tell the employee their payslip is out.
        //
        // This is the producer the notification lane left unwired: the
        // template, the dispatcher and the preferences all existed and were
        // tested, and nothing ever called them, so the message never happened.
        //
        // It goes through the dispatcher rather than the outbox directly, so
        // the person's own preferences decide the channel and the timing, a
        // category they turned off is not sent, and the dedup key is derived
        // from the DELIVERY - so a retried release cannot tell them twice.
        //
        // It must never fail a delivery that already succeeded: the payslip is
        // out, and a message that could not be queued is a smaller problem than
        // reporting the release as failed.
        try {
          await this.dispatcher.dispatchToEmployee({
            tenantId,
            category: 'PAYSLIP_RELEASED',
            employeeId,
            subjectId: deliveryId,
            payload: {
              employeeName,
              periodLabel,
              netPayPaise,
              releasedOn: formatDay(new Date().toISOString().slice(0, 10)),
            },
          });
        } catch {
          /* the payslip is delivered; the message is the smaller failure */
        }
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

    // The run becomes PUBLISHED when the release is COMPLETE: every payslip
    // that is meant to go out has gone out. A partial publish - a selection,
    // or a payslip kept back on purpose - leaves the run LOCKED so the rest
    // can follow with another call; a completed release makes it PUBLISHED so
    // nothing is ever delivered twice. A release that sent nothing at all
    // (everything held) has published nothing.
    const unSent = await this.db.withTenant(tenantId, async (client) => {
      const r = await client.query<{ n: number; sent: number }>(
        `SELECT count(*) FILTER (WHERE status <> 'SENT')::int AS n,
                count(*) FILTER (WHERE status = 'SENT')::int AS sent
           FROM payroll_release_deliveries
          WHERE tenant_id=$1 AND run_id=$2`,
        [tenantId, runId],
      );
      return r.rows[0]!;
    });
    if (unSent.n === 0 && unSent.sent > 0) {
      await this.db.withTenant(tenantId, async (client) => {
        await client.query(
          `UPDATE payroll_runs SET status='PUBLISHED' WHERE tenant_id=$1 AND id=$2`,
          [tenantId, runId],
        );
      });
    }

    if (anyFailed) {
      // A release that delivered nothing is FAILED, not PARTIAL. 'PARTIAL'
      // says "some of it worked"; when nothing was delivered that is a lie,
      // and it is the same lie the silent fallback told.
      const releaseStatus = sentCount === 0 ? 'FAILED' : 'PARTIAL';
      await this.db.withTenant(tenantId, async (client) => {
        await client.query(`UPDATE payroll_releases SET status=$3 WHERE tenant_id=$1 AND run_id=$2`, [
          tenantId,
          runId,
          releaseStatus,
        ]);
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
        `SELECT id, employee_id, channel, status, attempts, last_error, queued_at, sent_at, failed_at, dead_lettered_at,
                held, held_reason, held_by, held_at
           FROM payroll_release_deliveries WHERE tenant_id=$1 AND run_id=$2 ORDER BY queued_at, id`,
        [tenantId, runId],
      );
      return r.rows;
    });
    return { release, deliveries, summary: this.summarise(deliveries) };
  }

  /**
   * What the release actually did, counted.
   *
   * The delivery rows already say, per employee, whether the payslip was
   * delivered. This says it once for the whole release, so a caller cannot
   * mistake "the release finished" for "the payslips were delivered": a
   * release whose deliveries all failed is not a successful release, and it
   * must not read like one.
   */
  private summarise(deliveries: any[]): {
    total: number;
    sent: number;
    failed: number;
    pending: number;
    deadLettered: number;
    held: number;
    delivered: boolean;
  } {
    const count = (status: string) => deliveries.filter((d) => d?.status === status).length;
    const sent = count('SENT');
    const failed = count('FAILED');
    const pending = count('PENDING');
    const deadLettered = count('DEAD_LETTERED');
    // A held delivery is kept back ON PURPOSE, so it is not part of "has the
    // release delivered what it was meant to deliver": the answer is about
    // the payslips that were meant to go out.
    const held = deliveries.filter((d) => d?.held).length;
    const meantToGoOut = deliveries.length - held;
    return {
      total: deliveries.length,
      sent,
      failed,
      pending,
      deadLettered,
      held,
      delivered: meantToGoOut > 0 && sent === meantToGoOut,
    };
  }

  /**
   * The adapter for a channel, or the honest reason there is none.
   *
   * A channel that is not configured is the deployment's problem: 503, with
   * the configuration that is missing in the message. A channel that does
   * not exist is the request's problem: 400. Neither of them may be turned
   * into a delivery.
   */
  private adapterFor(channel: string): DeliveryAdapter {
    try {
      return buildAdapter(channel);
    } catch (error) {
      if (error instanceof UnknownDeliveryChannelError) {
        throw new BadRequestException(error.message);
      }
      if (error instanceof DeliveryConfigurationError) {
        throw new ServiceUnavailableException(error.message);
      }
      throw error;
    }
  }

  /**
   * Keep ONE payslip back before it goes out.
   *
   * A payslip that has been SENT can never be held: it is already in the
   * employee's hands and no flag can bring it back. Everything else can be -
   * the delivery keeps its state (PENDING or FAILED) and simply is not sent,
   * and the console shows who held it, when, and why, because "why is Priya's
   * payslip not going out" is a question someone will ask.
   */
  async hold(context: TenantContext, runId: string, deliveryId: string, reason?: string): Promise<any> {
    const tenantId = context.tenantId;
    const row = await this.deliveryRow(tenantId, runId, deliveryId);
    if (!row) throw new NotFoundException('delivery not found');
    if (row.status === 'SENT') {
      throw new BadRequestException('a payslip that has been delivered cannot be held; it cannot be unsent');
    }
    const note = reason ? String(reason).slice(0, 500) : null;
    await this.db.withTenant(tenantId, async (client) => {
      await client.query(
        `UPDATE payroll_release_deliveries
            SET held = true, held_reason = $4, held_by = $5, held_at = now()
          WHERE tenant_id = $1 AND run_id = $2 AND id = $3`,
        [tenantId, runId, deliveryId, note, context.userId ?? null],
      );
      await writeAuditLog(client, {
        tenantId,
        actorId: context.userId ?? null,
        action: 'payslip_release.held',
        entity: 'payroll_release_delivery',
        entityId: deliveryId,
        after: { employeeId: row.employee_id, reason: note },
      });
    });
    return this.status(context, runId);
  }

  /** Let a held payslip go again. The hold itself stays in the audit trail. */
  async unhold(context: TenantContext, runId: string, deliveryId: string): Promise<any> {
    const tenantId = context.tenantId;
    const row = await this.deliveryRow(tenantId, runId, deliveryId);
    if (!row) throw new NotFoundException('delivery not found');
    await this.db.withTenant(tenantId, async (client) => {
      await client.query(
        `UPDATE payroll_release_deliveries
            SET held = false, held_reason = NULL, held_by = NULL, held_at = NULL
          WHERE tenant_id = $1 AND run_id = $2 AND id = $3`,
        [tenantId, runId, deliveryId],
      );
      await writeAuditLog(client, {
        tenantId,
        actorId: context.userId ?? null,
        action: 'payslip_release.unheld',
        entity: 'payroll_release_delivery',
        entityId: deliveryId,
        after: { employeeId: row.employee_id },
      });
    });
    return this.status(context, runId);
  }

  private async deliveryRow(
    tenantId: string,
    runId: string,
    deliveryId: string,
  ): Promise<{ id: string; employee_id: string; status: string; held: boolean } | null> {
    return this.db.withTenant(tenantId, async (client) => {
      const r = await client.query<{ id: string; employee_id: string; status: string; held: boolean }>(
        `SELECT id, employee_id, status, held FROM payroll_release_deliveries
          WHERE tenant_id=$1 AND run_id=$2 AND id=$3`,
        [tenantId, runId, deliveryId],
      );
      return r.rows[0] ?? null;
    });
  }

  async retry(context: TenantContext, runId: string, deliveryId?: string): Promise<any> {
    const tenantId = context.tenantId;

    // A held payslip is kept back on purpose: no retry may send it either.
    // This check happens BEFORE the query that only looks at failed rows,
    // because a held delivery can be PENDING - and "kept back" must refuse an
    // explicit attempt to send it, not silently do nothing.
    if (deliveryId) {
      const target = await this.deliveryRow(tenantId, runId, deliveryId);
      if (!target) throw new NotFoundException('delivery not found');
      if (target.held) {
        throw new BadRequestException('this payslip is held; unhold it before retrying');
      }
    }

    const rows = await this.db.withTenant(tenantId, async (client) => {
      let q = `SELECT id, employee_id, channel, status, attempts, last_error, held FROM payroll_release_deliveries WHERE tenant_id=$1 AND run_id=$2 AND status IN ('FAILED')`;
      const params: any[] = [tenantId, runId];
      if (deliveryId) {
        q += ` AND id=$3`;
        params.push(deliveryId);
      }
      const r = await client.query<any>(q, params);
      return r.rows;
    });

    const deliverable = rows.filter((row) => !row.held);

    for (const row of deliverable) {
      const channel = normalizeChannel(row.channel);
      let ad: DeliveryAdapter;
      try {
        ad = this.adapterFor(channel);
      } catch (error) {
        // The channel of this one delivery is not configured. It cannot be
        // made now, and saying so on the delivery row is the point - but the
        // other deliveries are retried anyway.
        const text = error instanceof Error ? error.message : String(error);
        await this.markFailed(tenantId, row.id, text, row.attempts + 1, false);
        continue;
      }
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
          // The database constrains the channel to the known set.
          channel: channel as DeliveryChannel,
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
