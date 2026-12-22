/**
 * Notification producers shared by the API and the worker.
 *
 * The dispatcher decides whether, on which channel and when a person hears
 * about something; these functions decide WHO is told and WHAT the message
 * says about the event. They live outside the Nest modules because the worker
 * (which computes payroll runs in the background and runs the periodic
 * reminder sweep) has no DI container: it hands the same functions its own
 * database pool.
 *
 * Every producer is safe to call twice: the dispatcher's dedup key is derived
 * from the event and the recipient, so a retried producer lands on the same
 * outbox row.
 */
import type pg from 'pg';
import type { DatabaseService } from '../db/database.service.js';
import { NotificationDispatcher } from './notification-dispatcher.js';
import { NotificationPreferencesService } from './notification-preferences.js';
import { NotificationService } from './notification.service.js';
import {
  buildNotificationTransport,
  type NotificationTransport,
} from './notification-transport.js';
import { formatDay, formatMonth } from './notification-text.js';
import { todayInIndia } from '../tds/tds-declaration.validation.js';

/** The part of DatabaseService a producer needs: a tenant-scoped transaction. */
export interface NotificationDb {
  withTenant<T>(tenantId: string, fn: (client: pg.PoolClient) => Promise<T>): Promise<T>;
}

/**
 * Build a dispatcher around any database with `withTenant`.
 *
 * Used by the worker, which owns a WorkerDatabase rather than the API's
 * injectable DatabaseService, and by tests that drive a producer directly.
 */
export function createNotificationDispatcher(
  db: NotificationDb,
  transport: NotificationTransport = buildNotificationTransport(),
): NotificationDispatcher {
  const database = db as unknown as DatabaseService;
  const notifications = new NotificationService(database, transport);
  const preferences = new NotificationPreferencesService(database);
  return new NotificationDispatcher(database, notifications, preferences);
}

/** An employee who has a portal account (a membership bound to the employee). */
export interface PortalEmployee {
  userId: string;
  employeeId: string;
  employeeName: string;
}

/**
 * The employees of a tenant who can be told something in the portal.
 *
 * Only ACTIVE and NOTICE employees: somebody who has left is not reminded to
 * upload a document or declare tax. An employee with no membership has nobody
 * to tell; the dispatcher's `dispatchToEmployee` says so when addressed by
 * employee id, and this list simply leaves them out.
 */
export async function listPortalEmployees(
  db: NotificationDb,
  tenantId: string,
): Promise<PortalEmployee[]> {
  return db.withTenant(tenantId, async (client) => {
    const { rows } = await client.query<{
      user_id: string;
      employee_id: string;
      full_name: string;
    }>(
      `SELECT m.user_id, e.id AS employee_id, e.full_name
         FROM memberships m
         JOIN employees e
           ON e.tenant_id = m.tenant_id AND e.id = m.employee_id
        WHERE m.tenant_id = $1
          AND e.status IN ('ACTIVE', 'NOTICE')
        ORDER BY e.employee_code, m.user_id`,
      [tenantId],
    );
    return rows.map((row) => ({
      userId: row.user_id,
      employeeId: row.employee_id,
      employeeName: row.full_name,
    }));
  });
}

export interface PayrollReadyInput {
  tenantId: string;
  runId: string;
  blockers: number;
  warnings: number;
}

/**
 * A payroll run was computed and is waiting for approval.
 *
 * WHO IS TOLD: every user of the tenant whose membership carries
 * `payroll.approve`, EXCEPT the user who prepared the run. The approver and
 * the preparer must be two different people, so telling the preparer would
 * ask them to do something the product will refuse. A run with no recorded
 * creator has nobody to exclude.
 *
 * The run, its period, the entity and the preparer's name are read inside
 * the tenant's own transaction. Nothing is read across tenants.
 */
export async function notifyPayrollReadyForApproval(
  dispatcher: NotificationDispatcher,
  db: NotificationDb,
  input: PayrollReadyInput,
): Promise<{ recipients: number; queued: number }> {
  const facts = await db.withTenant(input.tenantId, async (client) => {
    const run = await client.query<{
      created_by: string | null;
      start_date: string;
      entity_name: string;
      creator_name: string | null;
      creator_email: string | null;
    }>(
      `SELECT r.created_by,
              p.start_date,
              le.name AS entity_name,
              u.full_name AS creator_name,
              u.email AS creator_email
         FROM payroll_runs r
         JOIN payroll_periods p
           ON p.tenant_id = r.tenant_id AND p.id = r.period_id
         JOIN legal_entities le
           ON le.tenant_id = r.tenant_id AND le.id = r.entity_id
         LEFT JOIN users u
           ON u.tenant_id = r.tenant_id AND u.id = r.created_by
        WHERE r.tenant_id = $1 AND r.id = $2`,
      [input.tenantId, input.runId],
    );
    const row = run.rows[0];
    if (!row) return null;
    const approvers = await client.query<{ user_id: string }>(
      `SELECT m.user_id
         FROM memberships m
        WHERE m.tenant_id = $1
          AND 'payroll.approve' = ANY(m.roles)
          AND ($2::uuid IS NULL OR m.user_id <> $2::uuid)
        ORDER BY m.user_id`,
      [input.tenantId, row.created_by],
    );
    return { row, approverIds: approvers.rows.map((r) => r.user_id) };
  });
  if (!facts) return { recipients: 0, queued: 0 };

  const payload = {
    periodLabel: formatMonth(String(facts.row.start_date).slice(0, 7)),
    entityName: facts.row.entity_name,
    preparedBy:
      facts.row.creator_name ?? facts.row.creator_email ?? 'a member of your payroll team',
    blockers: input.blockers,
    warnings: input.warnings,
  };

  let queued = 0;
  for (const recipientUserId of facts.approverIds) {
    const outcome = await dispatcher.dispatch({
      tenantId: input.tenantId,
      category: 'PAYROLL_READY_FOR_APPROVAL',
      recipientUserId,
      subjectId: input.runId,
      event: 'READY',
      payload,
    });
    if (outcome.queued && !outcome.deduplicated) queued += 1;
  }
  return { recipients: facts.approverIds.length, queued };
}

export interface DeclarationWindowOpenedInput {
  tenantId: string;
  financialYear: string;
  /** ISO instant the window was opened - part of the event key. */
  openedAt: string;
  /** The planned closing date (YYYY-MM-DD), or null when none was set. */
  closesOn: string | null;
}

/**
 * A declaration window was opened: tell every employee with a portal account.
 *
 * The event key carries the opening instant, so reopening a window later is a
 * new event (and is told again), while the same opening produced twice is one
 * row per employee.
 */
export async function notifyDeclarationWindowOpened(
  dispatcher: NotificationDispatcher,
  db: NotificationDb,
  input: DeclarationWindowOpenedInput,
): Promise<{ recipients: number; queued: number }> {
  const recipients = await listPortalEmployees(db, input.tenantId);
  const payload = {
    taxYear: `financial year ${input.financialYear}`,
    state: 'OPEN' as const,
    closesOn: input.closesOn ? formatDay(input.closesOn) : null,
  };
  let queued = 0;
  for (const recipient of recipients) {
    const outcome = await dispatcher.dispatch({
      tenantId: input.tenantId,
      category: 'DECLARATION_WINDOW',
      recipientUserId: recipient.userId,
      subjectId: input.financialYear,
      event: `OPEN:${input.openedAt}`,
      payload: { ...payload, employeeName: recipient.employeeName },
    });
    if (outcome.queued && !outcome.deduplicated) queued += 1;
  }
  return { recipients: recipients.length, queued };
}

/** The database the reminder sweep needs: tenant transactions and a pool. */
export interface SweepDb extends NotificationDb {
  pool: pg.Pool;
}

export interface ReminderSweepResult {
  tenants: number;
  closingMessages: number;
  documentMessages: number;
  /**
   * Tenants that were removed while the sweep was running. Their reminder is
   * moot (there is nobody left to tell); every other failure is an error.
   */
  vanishedTenants: number;
  /** Tenants whose sweep failed; the rest still ran. */
  errors: number;
}

export interface ReminderSweepOptions {
  /** The instant the sweep is for; defaults to now. Injected by tests. */
  now?: Date;
  /** Called when one tenant's sweep fails, so the worker can log it. */
  onError?: (tenantId: string, error: unknown) => void;
}

const WINDOW_KEY_PREFIX = 'tds.declarationWindow.';

function addDays(isoDay: string, days: number): string {
  const date = new Date(`${isoDay}T00:00:00Z`);
  return new Date(date.getTime() + days * 86_400_000).toISOString().slice(0, 10);
}

/** The Monday of the ISO week that contains the day. */
function weekStart(isoDay: string): string {
  const date = new Date(`${isoDay}T00:00:00Z`);
  const mondayOffset = (date.getUTCDay() + 6) % 7;
  return new Date(date.getTime() - mondayOffset * 86_400_000).toISOString().slice(0, 10);
}

/**
 * The periodic reminders: a declaration window about to close, and documents
 * that are still not on file.
 *
 * The worker runs this without a tenant context, so the only cross-tenant
 * read is the narrow `notification_sweep_tenants(p_today)` function (it
 * returns tenant ids that have work waiting and nothing else); everything
 * else happens inside the tenant's own transaction under row-level security.
 *
 * Both reminders are deduplicated by the dispatcher, so running the sweep
 * every minute is safe:
 *   - the CLOSING reminder fires once per employee per window, when the
 *     planned closing date is today or within the next seven days. A window
 *     opened without a closing date has no deadline to remind about and is
 *     skipped honestly rather than inventing a date;
 *   - DOCUMENT_PENDING fires once per employee per missing document per ISO
 *     week, and stops as soon as the document is uploaded.
 */
export async function sweepNotificationReminders(
  dispatcher: NotificationDispatcher,
  db: SweepDb,
  options: ReminderSweepOptions = {},
): Promise<ReminderSweepResult> {
  const now = options.now ?? new Date();
  const today = todayInIndia(now);
  const tenants = await db.pool.query<{ sweep_tenant_id: string }>(
    'SELECT * FROM notification_sweep_tenants($1::date)',
    [today],
  );

  let closingMessages = 0;
  let documentMessages = 0;
  let vanishedTenants = 0;
  let errors = 0;

  for (const row of tenants.rows) {
    const tenantId = row.sweep_tenant_id;
    try {
      // --- DECLARATION_WINDOW: closing soon ---
      const windows = await db.withTenant(tenantId, async (client) => {
        const { rows } = await client.query<{
          key: string;
          value: Record<string, unknown> | null;
        }>(
          `SELECT key, value
             FROM tenant_settings
            WHERE tenant_id = $1 AND key LIKE $2
              AND recorded_until IS NULL AND valid_to IS NULL
              AND valid_from <= current_date
              AND value->>'status' = 'OPEN'`,
          [tenantId, `${WINDOW_KEY_PREFIX}%`],
        );
        return rows;
      });

      const dueWindows = windows
        .map((win) => {
          const value = win.value ?? {};
          const closesOn = typeof value.closesOn === 'string' ? value.closesOn : null;
          return {
            financialYear: win.key.slice(WINDOW_KEY_PREFIX.length),
            closesOn,
            openedAt: typeof value.openedAt === 'string' ? value.openedAt : '',
          };
        })
        .filter(
          (win): win is { financialYear: string; closesOn: string; openedAt: string } =>
            win.closesOn !== null &&
            /^\d{4}-\d{2}-\d{2}$/.test(win.closesOn) &&
            win.closesOn >= today &&
            win.closesOn <= addDays(today, 7),
        );

      if (dueWindows.length > 0) {
        const recipients = await listPortalEmployees(db, tenantId);
        for (const win of dueWindows) {
          for (const recipient of recipients) {
            const outcome = await dispatcher.dispatch({
              tenantId,
              category: 'DECLARATION_WINDOW',
              recipientUserId: recipient.userId,
              subjectId: win.financialYear,
              event: `CLOSING:${win.openedAt}:${win.closesOn}`,
              payload: {
                employeeName: recipient.employeeName,
                taxYear: `financial year ${win.financialYear}`,
                state: 'CLOSING',
                closesOn: formatDay(win.closesOn),
              },
            });
            if (outcome.queued && !outcome.deduplicated) closingMessages += 1;
          }
        }
      }

      // --- DOCUMENT_PENDING: still missing, reminded weekly ---
      const missing = await db.withTenant(tenantId, async (client) => {
        const { rows } = await client.query<{
          user_id: string;
          employee_id: string;
          full_name: string;
          date_of_joining: string | null;
          document_type: string;
          label: string | null;
        }>(
          `SELECT m.user_id,
                  e.id AS employee_id,
                  e.full_name,
                  e.date_of_joining,
                  dr.document_type,
                  dr.label
             FROM memberships m
             JOIN employees e
               ON e.tenant_id = m.tenant_id AND e.id = m.employee_id
             JOIN document_requirements dr
               ON dr.tenant_id = e.tenant_id
              AND dr.active AND dr.required
            WHERE m.tenant_id = $1
              AND e.status IN ('ACTIVE', 'NOTICE')
              AND NOT EXISTS (
                SELECT 1
                  FROM employee_documents ed
                 WHERE ed.tenant_id = e.tenant_id
                   AND ed.employee_id = e.id
                   AND ed.document_type = dr.document_type
                   AND ed.status = 'UPLOADED'
              )
            ORDER BY e.employee_code, m.user_id, dr.document_type`,
          [tenantId],
        );
        return rows;
      });

      const week = weekStart(today);
      const seen = new Set<string>();
      for (const row of missing) {
        const key = `${row.user_id}:${row.document_type}`;
        if (seen.has(key)) continue;
        seen.add(key);
        const outcome = await dispatcher.dispatch({
          tenantId,
          category: 'DOCUMENT_PENDING',
          recipientUserId: row.user_id,
          subjectId: row.employee_id,
          event: `DOC:${row.document_type}:WEEK:${week}`,
          payload: {
            employeeName: row.full_name,
            documentName: row.label || row.document_type,
            dueOn: row.date_of_joining ? formatDay(String(row.date_of_joining)) : null,
          },
        });
        if (outcome.queued && !outcome.deduplicated) documentMessages += 1;
      }
    } catch (error) {
      // A tenant can be removed between the moment the sweep listed it and
      // the moment a dispatch inserts its outbox row (the insert then fails
      // the tenant foreign key). That is not a failed reminder: there is no
      // tenant left to remind. Ask, inside that tenant's own RLS-narrowed
      // context, whether it still exists; only a confirmed absence is
      // skipped, and every other error is counted and reported.
      if (await tenantVanished(db, tenantId)) {
        vanishedTenants += 1;
        continue;
      }
      // One tenant's failure must not stop the sweep for the others.
      errors += 1;
      options.onError?.(tenantId, error);
    }
  }

  return {
    tenants: tenants.rows.length,
    closingMessages,
    documentMessages,
    vanishedTenants,
    errors,
  };
}

/** True when the tenant row is gone (RLS makes a deleted tenant return no row). */
async function tenantVanished(db: NotificationDb, tenantId: string): Promise<boolean> {
  try {
    return await db.withTenant(tenantId, async (client) => {
      const { rows } = await client.query('SELECT 1 FROM tenants WHERE id = $1', [tenantId]);
      return rows.length === 0;
    });
  } catch {
    // If existence cannot be established, report the original failure.
    return false;
  }
}
