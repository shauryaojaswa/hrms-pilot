/**
 * Notification fan-out.
 *
 * Producers queue a message; a worker-side send delivers it. Two properties
 * matter more than features here:
 *
 *   • idempotency: a producer retry must not send twice. A non-NULL
 *     idempotency_key is unique per tenant (partial unique index in 0010), and
 *     queue() uses INSERT ... ON CONFLICT DO NOTHING, returning the EXISTING row
 *     when the key is already present. Two callers with the same key produce
 *     exactly one row.
 *   • at-least-once delivery: sendPending() only flips QUEUED rows, and only
 *     after the transport succeeded; a failed send is recorded as FAILED with
 *     the error, never silently dropped.
 *
 * v1 runs the send inline. A production worker would lease rows
 * (FOR UPDATE SKIP LOCKED) and plug in a real NotificationTransport behind the
 * same interface.
 */
import { BadRequestException, Inject, Injectable } from '@nestjs/common';
import { DatabaseService } from '../db/database.service.js';
import {
  NOTIFICATION_CHANNELS,
  NOTIFICATION_TRANSPORT,
  type NotificationChannel,
  type NotificationMessage,
  type NotificationTransport,
} from './notification-transport.js';

export interface QueueNotificationInput {
  channel: NotificationChannel;
  recipient: string;
  subject?: string | null;
  body: string;
  template?: string | null;
  idempotencyKey?: string | null;
}

export interface QueuedNotification {
  id: string;
  status: string;
  createdAt: Date;
  /** true when the idempotency key already existed and nothing was inserted. */
  deduplicated: boolean;
}

export interface SendPendingResult {
  considered: number;
  sent: number;
  failed: number;
}

interface PendingRow {
  id: string;
  channel: NotificationChannel;
  recipient: string;
  subject: string | null;
  body: string;
  template: string | null;
}

const MAX_IDEMPOTENCY_KEY = 200;
const MAX_ERROR_LENGTH = 1000;

@Injectable()
export class NotificationService {
  constructor(
    @Inject(DatabaseService) private readonly db: DatabaseService,
    @Inject(NOTIFICATION_TRANSPORT) private readonly transport: NotificationTransport,
  ) {}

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
           (tenant_id, channel, recipient, subject, body, template, idempotency_key)
         VALUES ($1, $2, $3, $4, $5, $6, $7)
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

  /** Deliver QUEUED messages for one tenant through the configured transport. */
  async sendPending(tenantId: string, limit = 100): Promise<SendPendingResult> {
    const bounded = Number.isFinite(limit) ? Math.min(Math.max(Math.trunc(limit), 1), 500) : 100;

    const pending = await this.db.withTenant(tenantId, async (client) => {
      const result = await client.query<PendingRow>(
        `SELECT id, channel, recipient, subject, body, template
           FROM notifications
          WHERE tenant_id = $1 AND status = 'QUEUED'
          ORDER BY created_at, id
          LIMIT $2`,
        [tenantId, bounded],
      );
      return result.rows;
    });

    let sent = 0;
    let failed = 0;
    for (const row of pending) {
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
        const updated = await this.db.withTenant(tenantId, (client) =>
          client.query(
            `UPDATE notifications
                SET status = 'SENT', sent_at = now(), error = NULL
              WHERE tenant_id = $1 AND id = $2 AND status = 'QUEUED'`,
            [tenantId, row.id],
          ),
        );
        // rowCount 0 = another sender got there first; not a success of ours.
        if (updated.rowCount === 1) sent += 1;
      } catch (error) {
        const text = error instanceof Error ? error.message : String(error);
        failed += 1;
        await this.db.withTenant(tenantId, (client) =>
          client.query(
            `UPDATE notifications
                SET status = 'FAILED', error = $3
              WHERE tenant_id = $1 AND id = $2 AND status = 'QUEUED'`,
            [tenantId, row.id, text.slice(0, MAX_ERROR_LENGTH)],
          ),
        );
      }
    }

    return { considered: pending.length, sent, failed };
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
