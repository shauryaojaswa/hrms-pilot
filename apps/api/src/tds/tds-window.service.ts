/**
 * THE TDS DECLARATION WINDOW - and the review of what was declared in it.
 *
 * WHAT A WINDOW IS
 *
 * An employer opens a declaration window for a financial year, employees
 * declare inside it, and the employer closes it. The window is a DEADLINE,
 * and a deadline that the product does not keep is not a deadline: once the
 * window is closed, a declaration for that financial year is refused, and the
 * refusal says when the window closed.
 *
 * WHY IT LIVES IN `tenant_settings`
 *
 * The repository already has a table for exactly this shape: a tenant-scoped
 * value that changes over time, effective-dated (`valid_from` / `valid_to`)
 * and dated in its recording (`recorded_at` / `recorded_until`). The branding
 * logo uses it (apps/api/src/branding/branding.service.ts), and it is the
 * repo's convention rather than a second table invented by this lane. So:
 *
 *   `tds.declarationWindow.<financialYear>`   the window of one financial year
 *   `tds.declarationReview.<declarationId>`   the employer's decision on one
 *                                              declaration
 *
 * A review is its OWN row, not a column on the declaration: the declaration
 * is the employee's claim and is never rewritten by the employer's decision,
 * and two officers reviewing at the same time must not overwrite each other.
 *
 * THE DECISION IS NOT A STATUS COLUMN
 *
 * There is no `status` on `tds_declarations`, and none was invented here. A
 * declaration is either OPEN (the current one, `recorded_until IS NULL`), a
 * superseded version, or unreviewed - and the review row says which.
 *
 * WHAT THE WINDOW DOES NOT REFUSE
 *
 * The window refuses a NEW declaration after it closes. It does NOT refuse the
 * employer's own review: what was filed before the deadline still has to be
 * approved or rejected after it, or the declarations of the last day of the
 * window could never be processed at all.
 */
import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Inject,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import type pg from 'pg';
import { DatabaseService } from '../db/database.service.js';
import { writeAuditLog } from '../audit/audit-log.js';
import { ValidationError } from '../common/validation.js';
import type { TenantContext } from '../tenancy/tenant-context.js';
import { NotificationDispatcher } from '../notifications/notification-dispatcher.js';
import { notifyDeclarationWindowOpened } from '../notifications/notification-producers.js';
import {
  currentFinancialYear,
  financialYearBounds,
  requireIsoDay,
  requireRemarks,
  requireReviewDecision,
  todayInIndia,
  type ReviewDecision,
} from './tds-declaration.validation.js';

/** The window of one financial year. */
export type DeclarationWindowStatus = 'NOT_OPENED' | 'OPEN' | 'CLOSED';

export interface DeclarationWindow {
  financialYear: string;
  status: DeclarationWindowStatus;
  /** When the window was opened (ISO instant), null when it never was. */
  openedAt: string | null;
  /** The user who opened it. */
  openedBy: string | null;
  /** The name that user had at the time - the record keeps the name. */
  openedByName: string | null;
  /** When the window was closed, null while it is open. */
  closedAt: string | null;
  closedBy: string | null;
  closedByName: string | null;
  /**
   * The date the employer plans to close the window (YYYY-MM-DD), when one
   * was given at opening. Null means no deadline was recorded.
   */
  closesOn: string | null;
  /** A note the employer left on the window ("closing early - audit"). */
  note: string | null;
}

/** The employer's decision on one declaration. */
export interface DeclarationReview {
  declarationId: string;
  employeeId: string;
  employeeCode: string;
  employeeName: string;
  financialYear: string;
  decision: ReviewDecision;
  remarks: string | null;
  decidedBy: string | null;
  decidedByName: string | null;
  decidedAt: string | null;
}

/**
 * What is still outstanding for one employee.
 *
 * `NOT_DECLARED`  nobody has declared anything for this financial year.
 * `AWAITING_REVIEW` a declaration is on file and no officer has decided yet.
 * `REJECTED`       a declaration was rejected and the employee has not filed
 *                  a new one; the old one is the last word until they do.
 */
export type PendingState = 'NOT_DECLARED' | 'AWAITING_REVIEW' | 'REJECTED';

export interface PendingDeclaration {
  employeeId: string;
  employeeCode: string;
  employeeName: string;
  state: PendingState;
  declarationId: string | null;
  /** The day the declaration on file took effect. */
  validFrom: string | null;
  /** The regime on file, in the API's own words ('NEW' / 'OLD'). */
  regime: string | null;
  review: DeclarationReview | null;
}

const WINDOW_KEY = 'tds.declarationWindow';
const REVIEW_KEY = 'tds.declarationReview';

function windowKey(financialYear: string): string {
  return `${WINDOW_KEY}.${financialYear}`;
}

function reviewKey(declarationId: string): string {
  return `${REVIEW_KEY}.${declarationId}`;
}

interface StoredWindow {
  financialYear?: string | null;
  status?: string | null;
  openedAt?: string | null;
  openedBy?: string | null;
  openedByName?: string | null;
  closedAt?: string | null;
  closedBy?: string | null;
  closedByName?: string | null;
  closesOn?: string | null;
  note?: string | null;
}

@Injectable()
export class TdsWindowService {
  // Explicit @Inject: esbuild emits no design:paramtypes metadata.
  constructor(
    @Inject(DatabaseService) private readonly db: DatabaseService,
    @Inject(NotificationDispatcher) private readonly dispatcher: NotificationDispatcher,
  ) {}

  /** The window of a financial year. A year with no window was never opened. */
  async window(context: TenantContext, financialYear: string): Promise<DeclarationWindow> {
    return this.db.withTenant(context.tenantId, async (client) => {
      const row = await this.readWindowRow(client, context.tenantId, financialYear);
      return this.toWindow(financialYear, row?.value ?? null);
    });
  }

  /**
   * Open the window for a financial year.
   *
   * The previous row is CLOSED, not overwritten: a window that was opened,
   * closed and opened again is a history of three states, and the state that
   * was in force on a given day is still readable.
   */
  async open(
    context: TenantContext,
    financialYear: string,
    note?: string,
    closesOn?: string | null,
  ): Promise<DeclarationWindow> {
    const trimmed = note && note.trim() ? note.trim().slice(0, 500) : null;
    let plannedClose: string | null = null;
    if (closesOn !== undefined && closesOn !== null && closesOn !== '') {
      try {
        plannedClose = requireIsoDay(closesOn, 'closesOn');
      } catch (error) {
        if (error instanceof ValidationError) throw new BadRequestException(error.message);
        throw error;
      }
      if (plannedClose < todayInIndia()) {
        throw new BadRequestException('closesOn cannot be in the past');
      }
    }
    const name = await this.userName(context, context.userId);

    const opened = await this.db.withTenant(context.tenantId, async (client) => {
      const current = await this.readWindowRow(client, context.tenantId, financialYear);
      if (current?.value?.status === 'OPEN') {
        throw new ConflictException(
          `the declaration window for ${financialYear} is already open`,
        );
      }
      await this.closeSetting(client, context.tenantId, windowKey(financialYear));

      const openedAt = new Date().toISOString();
      const value: StoredWindow = {
        financialYear,
        status: 'OPEN',
        openedAt,
        openedBy: context.userId,
        openedByName: name,
        closedAt: null,
        closedBy: null,
        closedByName: null,
        closesOn: plannedClose,
        note: trimmed,
      };
      await client.query(
        `INSERT INTO tenant_settings (tenant_id, key, value, valid_from, recorded_at, created_by)
         VALUES ($1, $2, $3::jsonb, current_date, clock_timestamp(), $4)`,
        [context.tenantId, windowKey(financialYear), JSON.stringify(value), context.userId],
      );
      await writeAuditLog(client, {
        tenantId: context.tenantId,
        actorId: context.userId,
        action: 'tds.declaration_window.opened',
        entity: 'tds_declaration_window',
        entityId: financialYear,
        after: {
          financialYear,
          openedAt,
          openedBy: context.userId,
          openedByName: name,
          closesOn: plannedClose,
          note: trimmed,
        },
      });
      return this.toWindow(financialYear, value);
    });

    // Tell the employees the window is open. The window IS open at this point:
    // a notification that could not be queued is the smaller failure and must
    // not make the employer think the open was rolled back.
    try {
      await notifyDeclarationWindowOpened(this.dispatcher, this.db, {
        tenantId: context.tenantId,
        financialYear,
        openedAt: String(opened.openedAt),
        closesOn: plannedClose,
      });
    } catch {
      /* the window is open; the message is the smaller failure */
    }
    return opened;
  }

  /** Close the window. A window that is not open cannot be closed. */
  async close(context: TenantContext, financialYear: string): Promise<DeclarationWindow> {
    const name = await this.userName(context, context.userId);

    return this.db.withTenant(context.tenantId, async (client) => {
      const current = await this.readWindowRow(client, context.tenantId, financialYear);
      if (!current?.value?.status || current.value.status !== 'OPEN') {
        throw new ConflictException(
          `the declaration window for ${financialYear} is not open`,
        );
      }
      await this.closeSetting(client, context.tenantId, windowKey(financialYear));

      const closedAt = new Date().toISOString();
      const value: StoredWindow = {
        ...(current.value as StoredWindow),
        status: 'CLOSED',
        closedAt,
        closedBy: context.userId,
        closedByName: name,
      };
      await client.query(
        `INSERT INTO tenant_settings (tenant_id, key, value, valid_from, recorded_at, created_by)
         VALUES ($1, $2, $3::jsonb, current_date, clock_timestamp(), $4)`,
        [context.tenantId, windowKey(financialYear), JSON.stringify(value), context.userId],
      );
      await writeAuditLog(client, {
        tenantId: context.tenantId,
        actorId: context.userId,
        action: 'tds.declaration_window.closed',
        entity: 'tds_declaration_window',
        entityId: financialYear,
        before: { financialYear, status: 'OPEN' },
        after: { financialYear, status: 'CLOSED', closedAt, closedBy: context.userId, closedByName: name },
      });
      return this.toWindow(financialYear, value);
    });
  }

  /**
   * REFUSE A DECLARATION WHEN THE WINDOW IS CLOSED.
   *
   * The message names the day the window closed, because "you are late" is
   * not something anybody can act on.
   *
   * It takes the caller's OWN transaction: the check and the write must be
   * one decision, or an officer who closes the window in the same second as
   * an employee's declaration would get two different answers.
   */
  async assertAcceptsDeclarations(
    client: pg.PoolClient,
    tenantId: string,
    financialYear: string,
  ): Promise<void> {
    const current = await this.readWindowRow(client, tenantId, financialYear);
    const status = current?.value?.status ?? 'NOT_OPENED';
    if (status !== 'CLOSED') return;
    const closedAt = String(current?.value?.closedAt ?? '').slice(0, 10);
    throw new ConflictException(
      `the declaration window for ${financialYear} closed on ${closedAt}; ` +
        'declarations are no longer accepted for that financial year',
    );
  }

  /**
   * Everybody whose declaration is still outstanding, BY NAME.
   *
   * This is the pre-flight warning: it names the people, not the count. A
   * payroll officer can go and ask Ravi; a count alone tells them nothing.
   */
  async pending(context: TenantContext, financialYear: string): Promise<PendingDeclaration[]> {
    const bounds = financialYearBounds(financialYear);
    return this.db.withTenant(context.tenantId, async (client) => {
      const employees = await client.query<{
        id: string;
        employee_code: string;
        full_name: string;
      }>(
        `SELECT id, employee_code, full_name
           FROM employees
          WHERE tenant_id = $1
            -- A DRAFT record is a placeholder, not a person who was employed.
            AND status <> 'DRAFT'
            -- Somebody who joined after the year ended was never in this year's
            -- payroll, so they are not waiting for anything.
            AND date_of_joining <= $2::date
          ORDER BY employee_code`,
        [context.tenantId, bounds.end],
      );

      const declarations = await client.query<{
        id: string;
        employee_id: string;
        regime: string;
        valid_from: string;
      }>(
        `SELECT DISTINCT ON (employee_id) id, employee_id, regime, valid_from
           FROM tds_declarations
          WHERE tenant_id = $1 AND financial_year = $2 AND recorded_until IS NULL
          ORDER BY employee_id, valid_from DESC, recorded_at DESC`,
        [context.tenantId, financialYear],
      );

      const reviews = await this.readReviews(client, context.tenantId);
      const byEmployee = new Map(declarations.rows.map((row) => [row.employee_id, row]));

      const pending: PendingDeclaration[] = [];
      for (const employee of employees.rows) {
        const declaration = byEmployee.get(employee.id);
        if (!declaration) {
          pending.push({
            employeeId: employee.id,
            employeeCode: employee.employee_code,
            employeeName: employee.full_name,
            state: 'NOT_DECLARED',
            declarationId: null,
            validFrom: null,
            regime: null,
            review: null,
          });
          continue;
        }
        const review = reviews.get(declaration.id) ?? null;
        if (review?.decision === 'APPROVED') continue;
        pending.push({
          employeeId: employee.id,
          employeeCode: employee.employee_code,
          employeeName: employee.full_name,
          state: review?.decision === 'REJECTED' ? 'REJECTED' : 'AWAITING_REVIEW',
          declarationId: declaration.id,
          validFrom: declaration.valid_from,
          regime: declaration.regime,
          review,
        });
      }
      return pending;
    });
  }

  /**
   * The employer's decision on one declaration.
   *
   * A rejection MUST carry a reason (the employee has to be able to act on
   * it); an approval may carry one. The decision is recorded in its own row
   * and audited in the same transaction - the evidence cannot drift from the
   * decision.
   */
  async review(
    context: TenantContext,
    declarationId: string,
    decision: unknown,
    remarks: unknown,
  ): Promise<DeclarationReview> {
    const decided = requireReviewDecision(decision);
    const note = requireRemarks(remarks, decided);
    const name = await this.userName(context, context.userId);

    return this.db.withTenant(context.tenantId, async (client) => {
      const found = await client.query<{
        id: string;
        employee_id: string;
        financial_year: string;
        employee_code: string;
        full_name: string;
      }>(
        `SELECT d.id, d.employee_id, d.financial_year, e.employee_code, e.full_name
           FROM tds_declarations d
           JOIN employees e ON e.tenant_id = d.tenant_id AND e.id = d.employee_id
          WHERE d.tenant_id = $1 AND d.id = $2`,
        [context.tenantId, declarationId],
      );
      const row = found.rows[0];
      if (!row) throw new NotFoundException('declaration not found');

      const decidedAt = new Date().toISOString();
      const value = {
        declarationId: row.id,
        employeeId: row.employee_id,
        employeeCode: row.employee_code,
        employeeName: row.full_name,
        financialYear: row.financial_year,
        decision: decided,
        remarks: note,
        decidedBy: context.userId,
        decidedByName: name,
        decidedAt,
      };

      await this.closeSetting(client, context.tenantId, reviewKey(row.id));
      await client.query(
        `INSERT INTO tenant_settings (tenant_id, key, value, valid_from, recorded_at, created_by)
         VALUES ($1, $2, $3::jsonb, current_date, clock_timestamp(), $4)`,
        [context.tenantId, reviewKey(row.id), JSON.stringify(value), context.userId],
      );
      await writeAuditLog(client, {
        tenantId: context.tenantId,
        actorId: context.userId,
        action: decided === 'APPROVED' ? 'tds.declaration.approved' : 'tds.declaration.rejected',
        entity: 'tds_declaration',
        entityId: row.id,
        after: {
          declarationId: row.id,
          employeeCode: row.employee_code,
          financialYear: row.financial_year,
          decision: decided,
          remarks: note,
          decidedBy: context.userId,
          decidedByName: name,
          decidedAt,
        },
      });
      return value;
    });
  }

  /** The review of one declaration, or null when nobody has decided yet. */
  async reviewOf(
    context: TenantContext,
    declarationId: string,
  ): Promise<DeclarationReview | null> {
    return this.db.withTenant(context.tenantId, async (client) => {
      const reviews = await this.readReviews(client, context.tenantId, [declarationId]);
      return reviews.get(declarationId) ?? null;
    });
  }

  /** The financial year the product is in right now. */
  currentFinancialYear(): string {
    return currentFinancialYear();
  }

  /** A tenant user must hold `hr.write` to move a window or a review. */
  static requireHrWrite(context: TenantContext): void {
    if (!context.roles.includes('hr.write')) {
      throw new ForbiddenException('Missing role(s): hr.write');
    }
  }

  private async readWindowRow(
    client: pg.PoolClient,
    tenantId: string,
    financialYear: string,
  ): Promise<{ value: StoredWindow } | null> {
    const { rows } = await client.query(
      `SELECT value
         FROM tenant_settings
        WHERE tenant_id = $1 AND key = $2
          AND recorded_until IS NULL AND valid_to IS NULL
          AND valid_from <= current_date
        ORDER BY recorded_at DESC
        LIMIT 1`,
      [tenantId, windowKey(financialYear)],
    );
    const row = rows[0];
    if (!row) return null;
    return { value: (row.value ?? {}) as StoredWindow };
  }

  /** Every review of this tenant, keyed by the declaration it belongs to. */
  private async readReviews(
    client: pg.PoolClient,
    tenantId: string,
    only?: readonly string[],
  ): Promise<Map<string, DeclarationReview>> {
    const params: unknown[] = [tenantId, `${REVIEW_KEY}.%`];
    let sql = `SELECT key, value FROM tenant_settings
                WHERE tenant_id = $1 AND key LIKE $2
                  AND recorded_until IS NULL AND valid_to IS NULL`;
    if (only && only.length > 0) {
      params.push(only.map((id) => reviewKey(id)));
      sql += ` AND key = ANY($3::text[])`;
    }
    sql += ' ORDER BY recorded_at DESC';
    const { rows } = await client.query(sql, params);
    const map = new Map<string, DeclarationReview>();
    for (const row of rows) {
      const value = row.value as DeclarationReview | undefined;
      if (!value?.declarationId) continue;
      // The newest row for a key wins; the older one is closed history.
      if (!map.has(value.declarationId)) map.set(value.declarationId, value);
    }
    return map;
  }

  /** Close the current row of a settings key - the repo's temporal convention. */
  private async closeSetting(
    client: pg.PoolClient,
    tenantId: string,
    key: string,
  ): Promise<void> {
    await client.query(
      `UPDATE tenant_settings
          SET valid_to = CASE WHEN valid_from < current_date THEN current_date - 1 ELSE current_date END,
              recorded_until = now()
        WHERE tenant_id = $1 AND key = $2 AND recorded_until IS NULL AND valid_to IS NULL`,
      [tenantId, key],
    );
  }

  /** The name a user had at the moment the record was written. */
  private async userName(context: TenantContext, userId: string): Promise<string | null> {
    return this.db.withTenant(context.tenantId, async (client) => {
      const { rows } = await client.query<{ full_name: string | null }>(
        `SELECT full_name FROM users WHERE tenant_id = $1 AND id = $2`,
        [context.tenantId, userId],
      );
      return rows[0]?.full_name ?? null;
    });
  }

  private toWindow(financialYear: string, value: StoredWindow | null): DeclarationWindow {
    const status = (value?.status ?? 'NOT_OPENED') as DeclarationWindowStatus;
    return {
      financialYear,
      status: status === 'OPEN' || status === 'CLOSED' ? status : 'NOT_OPENED',
      openedAt: value?.openedAt ?? null,
      openedBy: value?.openedBy ?? null,
      openedByName: value?.openedByName ?? null,
      closedAt: value?.closedAt ?? null,
      closedBy: value?.closedBy ?? null,
      closedByName: value?.closedByName ?? null,
      closesOn: value?.closesOn ?? null,
      note: value?.note ?? null,
    };
  }
}
