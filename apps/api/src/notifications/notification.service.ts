/**
 * Notification fan-out.
 *
 * Producers queue a message; a worker-side send delivers it. Three
 * properties matter more than features here:
 *
 *   • idempotency: a producer retry must not send twice. A non-NULL
 *     idempotency_key is unique per tenant (partial unique index in 0010), and
 *     queue() uses INSERT ... ON CONFLICT DO NOTHING, returning the EXISTING row
 *     when the key is already present. Two callers with the same key produce
 *     exactly one row.
 *   • at-least-once delivery: the outbox only flips QUEUED rows, and only
 *     after the transport succeeded; a failed send is recorded as FAILED with
 *     the error, never silently dropped.
 *   • HONESTY: a message that was not delivered is never recorded as
 *     delivered. The transport refuses when the deployment cannot send, and
 *     the refusal is recorded on the row (still QUEUED, with the reason)
 *     instead of a status that says "sent".
 *
 * The delivery itself lives in `notification-outbox.ts`, which has no
 * framework imports: the worker drains the same outbox, in the same process
 * that runs the payroll job loop, and both paths write the same status.
 */
import { BadRequestException, Inject, Injectable } from '@nestjs/common';
import { DatabaseService } from '../db/database.service.js';
import {
  NOTIFICATION_CHANNELS,
  NOTIFICATION_TRANSPORT,
  type NotificationChannel,
  type NotificationTransport,
} from './notification-transport.js';
import { NotificationOutbox, type DrainResult } from './notification-outbox.js';

export interface QueueNotificationInput {
  channel: NotificationChannel;
  recipient: string;
  subject?: string | null;
  body: string;
  template?: string | null;
  idempotencyKey?: string | null;
  /**
   * When the message may first be sent.
   *
   * Null means "now". A date means the row is queued but NOT due, and the
   * outbox leaves it alone until it is - which is how a person who asked for
   * a daily message gets one daily message instead of one per event.
   */
  notBefore?: Date | null;
}

export interface QueuedNotification {
  id: string;
  status: string;
  createdAt: Date;
  /** true when the idempotency key already existed and nothing was inserted. */
  deduplicated: boolean;
}

/**
 * The summary of one drain pass.
 *
 * `failed` counts messages a provider refused - dead. A message the
 * deployment could not send is NOT failed: it is still QUEUED, and it is
 * counted by `drainPending()` as `refused`, with the reason that is missing.
 */
export interface SendPendingResult {
  considered: number;
  sent: number;
  failed: number;
}

const MAX_IDEMPOTENCY_KEY = 200;

@Injectable()
export class NotificationService {
  private readonly outbox: NotificationOutbox;

  constructor(
    @Inject(DatabaseService) private readonly db: DatabaseService,
    @Inject(NOTIFICATION_TRANSPORT) private readonly transport: NotificationTransport,
  ) {
    this.outbox = new NotificationOutbox(this.db, this.transport);
  }

  /** Queue one message. Same idempotencyKey twice → the same row, once. */
  async queue(tenantId: string, input: QueueNotificationInput): Promise<QueuedNotification> {
    const channel = input.channel;
    if (!NOTIFICATION_CHANNELS.includes(channel)) {
      throw new BadRequestException(
        `channel must be one of: ${NOTIFICATION_CHANNELS.join(', ')}`,
      );
    }
    const recipient = typeof input.recipient === 'string' ? input.recipient.trim() : '';
    if (recipient.length === 0) throw new BadRequestException('recipient is required');
    const body = typeof input.body === 'string' ? input.body : '';
    if (body.trim().length === 0) throw new BadRequestException('body is required');
    const idempotencyKey = this.normalizeKey(input.idempotencyKey);

    return this.db.withTenant(tenantId, async (client) => {
      const inserted = await client.query<{ id: string; status: string; created_at: Date }>(
        `INSERT INTO notifications
           (tenant_id, channel, recipient, subject, body, template, idempotency_key, next_attempt_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7, COALESCE($8::timestamptz, now()))
         ON CONFLICT (tenant_id, idempotency_key) WHERE idempotency_key IS NOT NULL
         DO NOTHING
         RETURNING id, status, created_at`,
        [
          tenantId,
          channel,
          recipient,
          input.subject ?? null,
          body,
          input.template ?? null,
          idempotencyKey,
          input.notBefore ? input.notBefore.toISOString() : null,
        ],
      );
      const insertedRow = inserted.rows[0];
      if (insertedRow) {
        return {
          id: insertedRow.id,
          status: insertedRow.status,
          createdAt: insertedRow.created_at,
          deduplicated: false,
        };
      }

      // Conflict: the key is already there. Return that row, never a second one.
      const existing = await client.query<{ id: string; status: string; created_at: Date }>(
        `SELECT id, status, created_at FROM notifications
          WHERE tenant_id = $1 AND idempotency_key = $2`,
        [tenantId, idempotencyKey],
      );
      const existingRow = existing.rows[0];
      if (!existingRow) {
        // Only reachable if a key was provided but the conflicting row vanished.
        throw new Error('notification idempotency conflict without an existing row');
      }
      return {
        id: existingRow.id,
        status: existingRow.status,
        createdAt: existingRow.created_at,
        deduplicated: true,
      };
    });
  }

  /**
   * Deliver QUEUED messages for one tenant through the configured transport.
   *
   * The summary says what happened: how many rows were looked at, how many a
   * provider accepted, and how many a provider refused. A message the
   * DEPLOYMENT could not send is not in `failed` - it is still QUEUED, and
   * `drainPending()` counts it as `refused`.
   */
  async sendPending(tenantId: string, limit = 100): Promise<SendPendingResult> {
    const outcome = await this.outbox.drain(tenantId, limit);
    return {
      considered: outcome.considered,
      sent: outcome.sent,
      failed: outcome.failed,
    };
  }

  /**
   * The FULL outcome of one drain pass, including the refusals.
   *
   * `refused` is the count of messages the deployment could not send, and
   * `refusal` says why - the configuration that is missing. A caller that
   * only sees `sent` can still tell that nothing went out; a caller that
   * sees `refused` can tell that the deployment is the problem.
   */
  async drainPending(tenantId: string, limit = 100): Promise<DrainResult> {
    return this.outbox.drain(tenantId, limit);
  }

  private normalizeKey(value: string | null | undefined): string | null {
    if (value === null || value === undefined) return null;
    const key = String(value).trim();
    if (key.length === 0) throw new BadRequestException('idempotencyKey must not be empty');
    if (key.length > MAX_IDEMPOTENCY_KEY) {
      throw new BadRequestException(`idempotencyKey is limited to ${MAX_IDEMPOTENCY_KEY} characters`);
    }
    return key;
  }
}
