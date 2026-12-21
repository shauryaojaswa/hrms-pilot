/**
 * The notification outbox: what is owed, and what actually went out.
 *
 * The outbox is the `notifications` table (0010): a producer INSERTs a QUEUED
 * row, and something else delivers it. This file owns the second half of that
 * contract, and it owns it HONESTLY:
 *
 *   - a message that a provider accepted becomes SENT, with the time it went;
 *   - a message a provider REFUSED becomes FAILED, with the provider's reason;
 *   - a message the DEPLOYMENT could not send - no provider, no provider for
 *     that channel - stays QUEUED, with the reason on the row. It is still
 *     owed: nothing was delivered, and nothing pretends otherwise.
 *
 * The third case is the one this file exists for. The default transport used
 * to return a provider message id for every message, so every row became SENT
 * and nothing was ever delivered.
 *
 * TWO PATHS, ONE TRUTH
 *
 * `drain()` is the tenant-scoped path: it looks at one tenant's due rows and
 * delivers them. `sendClaimed()` is the worker path: the worker has claimed
 * a row ACROSS tenants (the only cross-tenant door, `claim_pending_notifications`
 * in 0054) and now delivers that one row inside the tenant's own transaction.
 * Both paths run the same delivery and write the same status, so the status
 * of a notification never depends on who happened to send it.
 *
 * TENANT SAFETY
 *
 * Every query in this file runs inside a tenant transaction, so row-level
 * security decides what it can see: a drain of tenant A can never read, send
 * or mark a row of tenant B, and a claimed row that is read in the wrong
 * tenant's context is simply not there.
 *
 * This file has no framework imports: the worker drains the outbox in the
 * same process that runs the payroll job loop.
 */
import type pg from 'pg';
import { NotificationConfigurationError } from './notification-errors.js';
import type { NotificationMessage, NotificationTransport } from './notification-transport.js';

/** The slice of the database the outbox needs: one tenant transaction. */
export interface TenantDatabase {
  withTenant<T>(tenantId: string, fn: (client: pg.PoolClient) => Promise<T>): Promise<T>;
}

/** What happened to one notification. */
export type DeliveryOutcome = 'sent' | 'failed' | 'refused' | 'skipped';

/**
 * The honest outcome of one drain pass.
 *
 * `refused` is the count of messages the DEPLOYMENT could not send - a
 * configuration refusal, not a failure of the message. `failed` is the count
 * of messages a provider refused. The two are never added together, because
 * they are not the same thing and the person who fixes them is not the same
 * person.
 */
export interface DrainResult {
  /** Rows looked at. */
  considered: number;
  /** Rows a provider accepted. */
  sent: number;
  /** Rows a provider refused - dead, FAILED, with the reason. */
  failed: number;
  /** Rows the deployment could not send - still QUEUED, with the reason. */
  refused: number;
  /** Why the deployment could not send, when it could not. */
  refusal: string | null;
}

interface PendingRow {
  id: string;
  channel: NotificationMessage['channel'];
  recipient: string;
  subject: string | null;
  body: string;
  template: string | null;
}

interface Delivered {
  outcome: DeliveryOutcome;
  reason: string | null;
}

const MAX_ERROR_LENGTH = 1000;
/**
 * How long a refused message waits before it is tried again.
 *
 * A configuration refusal is not the message's fault and the operator's fix
 * takes time; without a wait the worker would re-refuse the same rows every
 * poll. A minute is short enough that a fix takes effect promptly and long
 * enough that the outbox is not hot-looping.
 */
const REFUSAL_BACKOFF_SECONDS = 60;

export class NotificationOutbox {
  constructor(
    private readonly db: TenantDatabase,
    private readonly transport: NotificationTransport,
  ) {}

  /**
   * Deliver this tenant's due notifications.
   *
   * Only rows that are QUEUED, due, and not held by another worker's live
   * lease are considered. A row that is already SENT is never sent again.
   */
  async drain(tenantId: string, limit = 100): Promise<DrainResult> {
    const bounded = Number.isFinite(limit) ? Math.min(Math.max(Math.trunc(limit), 1), 500) : 100;

    const pending = await this.db.withTenant(tenantId, async (client) => {
      const result = await client.query<PendingRow>(
        `SELECT id, channel, recipient, subject, body, template
           FROM notifications
          WHERE tenant_id = $1 AND status = 'QUEUED'
            AND (next_attempt_at IS NULL OR next_attempt_at <= now())
            AND (lease_until IS NULL OR lease_until < now())
          ORDER BY created_at, id
          LIMIT $2`,
        [tenantId, bounded],
      );
      return result.rows;
    });

    let sent = 0;
    let failed = 0;
    let refused = 0;
    let refusal: string | null = null;
    for (const row of pending) {
      const delivered = await this.deliver(tenantId, row, null);
      if (delivered.outcome === 'sent') sent += 1;
      else if (delivered.outcome === 'failed') failed += 1;
      else if (delivered.outcome === 'refused') {
        refused += 1;
        refusal ??= delivered.reason;
      }
    }

    return { considered: pending.length, sent, failed, refused, refusal };
  }

  /**
   * Deliver ONE notification that a worker has claimed.
   *
   * The claim was made across tenants (`claim_pending_notifications`), so the
   * row is read again HERE, inside the tenant's own transaction, where RLS
   * applies. A row that is not visible in this tenant's context was never
   * ours to send.
   */
  async sendClaimed(
    tenantId: string,
    notificationId: string,
    leaseWorker: string,
  ): Promise<DeliveryOutcome> {
    const row = await this.db.withTenant(tenantId, async (client) => {
      const result = await client.query<PendingRow>(
        `SELECT id, channel, recipient, subject, body, template
           FROM notifications
          WHERE tenant_id = $1 AND id = $2 AND status = 'QUEUED'`,
        [tenantId, notificationId],
      );
      return result.rows[0] ?? null;
    });
    if (!row) {
      // Not visible in this tenant's context: it was already delivered, or
      // it was never this tenant's row. Either way it is not a delivery.
      return 'skipped';
    }
    const delivered = await this.deliver(tenantId, row, leaseWorker);
    return delivered.outcome;
  }

  /**
   * Send one message and record what really happened.
   *
   * The status is written AFTER the send, and only when the send happened:
   * there is no path that records SENT for a message nobody accepted.
   */
  private async deliver(
    tenantId: string,
    row: PendingRow,
    leaseWorker: string | null,
  ): Promise<Delivered> {
    const message: NotificationMessage = {
      id: row.id,
      channel: row.channel,
      recipient: row.recipient,
      subject: row.subject,
      body: row.body,
      template: row.template,
    };

    try {
      await this.transport.send(message);
    } catch (error) {
      if (error instanceof NotificationConfigurationError) {
        // The deployment cannot deliver. The message is NOT lost: it stays
        // QUEUED, with the reason on the row, and it is tried again later.
        const reason = error.message;
        await this.recordRefusal(tenantId, row.id, leaseWorker, reason);
        return { outcome: 'refused', reason };
      }
      const text = error instanceof Error ? error.message : String(error);
      await this.recordFailure(tenantId, row.id, leaseWorker, text);
      return { outcome: 'failed', reason: text };
    }

    await this.recordSent(tenantId, row.id, leaseWorker);
    return { outcome: 'sent', reason: null };
  }

  /** The provider accepted the message: it is SENT, and it stays SENT. */
  private async recordSent(
    tenantId: string,
    id: string,
    leaseWorker: string | null,
  ): Promise<boolean> {
    const updated = await this.db.withTenant(tenantId, (client) =>
      client.query(
        `UPDATE notifications
            SET status = 'SENT', sent_at = now(), error = NULL, lease_until = NULL, lease_worker = NULL
          WHERE tenant_id = $1 AND id = $2 AND status = 'QUEUED'
            ${this.leaseGuard(leaseWorker, 3)}`,
        leaseWorker === null ? [tenantId, id] : [tenantId, id, leaseWorker],
      ),
    );
    // rowCount 0 = another sender got there first; not a success of ours.
    return updated.rowCount === 1;
  }

  /** The provider refused the message: it is dead, with the reason. */
  private async recordFailure(
    tenantId: string,
    id: string,
    leaseWorker: string | null,
    error: string,
  ): Promise<boolean> {
    const updated = await this.db.withTenant(tenantId, (client) =>
      client.query(
        `UPDATE notifications
            SET status = 'FAILED', error = $3, lease_until = NULL, lease_worker = NULL
          WHERE tenant_id = $1 AND id = $2 AND status = 'QUEUED'
            ${this.leaseGuard(leaseWorker, 4)}`,
        leaseWorker === null
          ? [tenantId, id, error.slice(0, MAX_ERROR_LENGTH)]
          : [tenantId, id, error.slice(0, MAX_ERROR_LENGTH), leaseWorker],
      ),
    );
    return updated.rowCount === 1;
  }

  /**
   * The deployment could not send the message.
   *
   * The row stays QUEUED - it is still owed - and carries the reason, so an
   * operator can see WHAT IS MISSING without reading the logs. It waits a
   * minute before it is tried again.
   */
  private async recordRefusal(
    tenantId: string,
    id: string,
    leaseWorker: string | null,
    error: string,
  ): Promise<boolean> {
    const updated = await this.db.withTenant(tenantId, (client) =>
      client.query(
        `UPDATE notifications
            SET error = $3,
                next_attempt_at = now() + make_interval(secs => $4),
                lease_until = NULL,
                lease_worker = NULL
          WHERE tenant_id = $1 AND id = $2 AND status = 'QUEUED'
            ${this.leaseGuard(leaseWorker, 5)}`,
        leaseWorker === null
          ? [tenantId, id, error.slice(0, MAX_ERROR_LENGTH), REFUSAL_BACKOFF_SECONDS]
          : [tenantId, id, error.slice(0, MAX_ERROR_LENGTH), REFUSAL_BACKOFF_SECONDS, leaseWorker],
      ),
    );
    return updated.rowCount === 1;
  }

  /**
   * The lease condition of the status update.
   *
   * A row that another worker holds a live lease on is not ours to mark, and
   * a row we hold is ours even if the lease has since expired - we did the
   * send, so we may record it.
   */
  private leaseGuard(leaseWorker: string | null, parameter: number): string {
    return leaseWorker === null
      ? 'AND (lease_until IS NULL OR lease_until < now())'
      : `AND (lease_worker = $${parameter} OR lease_until IS NULL OR lease_until < now())`;
  }
}
