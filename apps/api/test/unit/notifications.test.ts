import { describe, expect, it } from 'vitest';
import { BadRequestException } from '@nestjs/common';
import type { DatabaseService } from '../../src/db/database.service.js';
import {
  NotificationService,
  type QueueNotificationInput,
} from '../../src/notifications/notification.service.js';
import type {
  NotificationMessage,
  NotificationTransport,
} from '../../src/notifications/notification-transport.js';

// ── A tiny in-memory stand-in for the notifications table ────────────────
// It mirrors the two guarantees the SQL provides: the partial unique index on
// (tenant_id, idempotency_key) and the QUEUED → SENT/FAILED update.

interface FakeRow {
  id: string;
  tenant_id: string;
  channel: string;
  recipient: string;
  subject: string | null;
  body: string;
  template: string | null;
  idempotency_key: string | null;
  status: 'QUEUED' | 'SENT' | 'FAILED';
  error: string | null;
  created_at: Date;
  sent_at: Date | null;
}

class FakeNotificationsClient {
  readonly rows: FakeRow[] = [];
  private seq = 0;

  async query(sql: string, params: unknown[] = []): Promise<{ rows: unknown[]; rowCount: number }> {
    if (sql.includes('INSERT INTO notifications')) {
      const [tenantId, channel, recipient, subject, body, template, key] = params as [
        string,
        string,
        string,
        string | null,
        string,
        string | null,
        string | null,
      ];
      if (
        key !== null &&
        this.rows.some((row) => row.tenant_id === tenantId && row.idempotency_key === key)
      ) {
        return { rows: [], rowCount: 0 };
      }
      this.seq += 1;
      const row: FakeRow = {
        id: `n${this.seq}`,
        tenant_id: tenantId,
        channel,
        recipient,
        subject,
        body,
        template,
        idempotency_key: key,
        status: 'QUEUED',
        error: null,
        created_at: new Date(2026, 0, 1, 0, 0, this.seq),
        sent_at: null,
      };
      this.rows.push(row);
      return {
        rows: [{ id: row.id, status: row.status, created_at: row.created_at }],
        rowCount: 1,
      };
    }

    if (sql.includes('WHERE tenant_id = $1 AND idempotency_key = $2')) {
      const [tenantId, key] = params as [string, string];
      const row = this.rows.find(
        (entry) => entry.tenant_id === tenantId && entry.idempotency_key === key,
      );
      return {
        rows: row ? [{ id: row.id, status: row.status, created_at: row.created_at }] : [],
        rowCount: row ? 1 : 0,
      };
    }

    if (sql.startsWith('SELECT') && sql.includes("status = 'QUEUED'")) {
      const [tenantId, limit] = params as [string, number];
      const rows = this.rows
        .filter((row) => row.tenant_id === tenantId && row.status === 'QUEUED')
        .slice(0, limit)
        .map((row) => ({
          id: row.id,
          channel: row.channel,
          recipient: row.recipient,
          subject: row.subject,
          body: row.body,
          template: row.template,
        }));
      return { rows, rowCount: rows.length };
    }

    if (sql.includes("SET status = 'SENT'")) {
      const [tenantId, id] = params as [string, string];
      const row = this.rows.find(
        (entry) => entry.tenant_id === tenantId && entry.id === id && entry.status === 'QUEUED',
      );
      if (!row) return { rows: [], rowCount: 0 };
      row.status = 'SENT';
      row.sent_at = new Date();
      return { rows: [], rowCount: 1 };
    }

    if (sql.includes("SET status = 'FAILED'")) {
      const [tenantId, id, error] = params as [string, string, string];
      const row = this.rows.find(
        (entry) => entry.tenant_id === tenantId && entry.id === id && entry.status === 'QUEUED',
      );
      if (!row) return { rows: [], rowCount: 0 };
      row.status = 'FAILED';
      row.error = error;
      return { rows: [], rowCount: 1 };
    }

    throw new Error(`unexpected SQL in fake client: ${sql}`);
  }
}

class FakeDatabase {
  readonly client = new FakeNotificationsClient();
  async withTenant<T>(_tenantId: string, fn: (client: unknown) => Promise<T>): Promise<T> {
    return fn(this.client);
  }
}

class RecordingTransport implements NotificationTransport {
  readonly name = 'recording';
  readonly messages: NotificationMessage[] = [];
  failNext = false;

  async send(message: NotificationMessage): Promise<{ providerMessageId?: string }> {
    if (this.failNext) {
      this.failNext = false;
      throw new Error('provider unavailable');
    }
    this.messages.push(message);
    return { providerMessageId: `p-${message.id}` };
  }
}

function setup(): {
  service: NotificationService;
  db: FakeDatabase;
  transport: RecordingTransport;
} {
  const db = new FakeDatabase();
  const transport = new RecordingTransport();
  const service = new NotificationService(
    db as unknown as DatabaseService,
    transport,
  );
  return { service, db, transport };
}

const MESSAGE: QueueNotificationInput = {
  channel: 'EMAIL',
  recipient: 'asha@example.com',
  subject: 'Payslip for April',
  body: 'Your payslip is ready.',
  template: 'payslip.published',
  idempotencyKey: 'payslip:run-1:emp-1',
};

describe('notification idempotency', () => {
  it('queuing the same idempotency key twice creates exactly one row', async () => {
    const { service, db } = setup();

    const first = await service.queue('tenant-a', MESSAGE);
    const second = await service.queue('tenant-a', MESSAGE);

    expect(db.client.rows).toHaveLength(1);
    expect(first.deduplicated).toBe(false);
    expect(second.deduplicated).toBe(true);
    expect(second.id).toBe(first.id);
    expect(db.client.rows[0]!.status).toBe('QUEUED');
  });

  it('different keys create different rows', async () => {
    const { service, db } = setup();
    await service.queue('tenant-a', MESSAGE);
    await service.queue('tenant-a', { ...MESSAGE, idempotencyKey: 'payslip:run-1:emp-2' });
    expect(db.client.rows).toHaveLength(2);
  });

  it('a missing key means no dedup (two rows)', async () => {
    const { service, db } = setup();
    await service.queue('tenant-a', { ...MESSAGE, idempotencyKey: undefined });
    await service.queue('tenant-a', { ...MESSAGE, idempotencyKey: undefined });
    expect(db.client.rows).toHaveLength(2);
  });

  it('the same key in another tenant is a separate row', async () => {
    const { service, db } = setup();
    await service.queue('tenant-a', MESSAGE);
    await service.queue('tenant-b', MESSAGE);
    expect(db.client.rows).toHaveLength(2);
  });

  it('rejects an empty key and an unknown channel', async () => {
    const { service } = setup();
    await expect(service.queue('tenant-a', { ...MESSAGE, idempotencyKey: '  ' })).rejects.toThrow(
      BadRequestException,
    );
    await expect(
      service.queue('tenant-a', {
        ...MESSAGE,
        channel: 'PIGEON' as unknown as QueueNotificationInput['channel'],
      }),
    ).rejects.toThrow(BadRequestException);
  });
});

describe('notification sending', () => {
  it('sends QUEUED rows through the transport and marks them SENT', async () => {
    const { service, db, transport } = setup();
    await service.queue('tenant-a', MESSAGE);
    await service.queue('tenant-a', { ...MESSAGE, idempotencyKey: 'payslip:run-1:emp-2' });

    const result = await service.sendPending('tenant-a');

    expect(result).toEqual({ considered: 2, sent: 2, failed: 0 });
    expect(transport.messages).toHaveLength(2);
    expect(db.client.rows.every((row) => row.status === 'SENT')).toBe(true);
  });

  it('records a transport failure as FAILED with the error, never SENT', async () => {
    const { service, db, transport } = setup();
    await service.queue('tenant-a', MESSAGE);
    transport.failNext = true;

    const result = await service.sendPending('tenant-a');

    expect(result).toEqual({ considered: 1, sent: 0, failed: 1 });
    expect(db.client.rows[0]!.status).toBe('FAILED');
    expect(db.client.rows[0]!.error).toContain('provider unavailable');
  });

  it('does not resend rows that are already SENT', async () => {
    const { service, transport } = setup();
    await service.queue('tenant-a', MESSAGE);
    await service.sendPending('tenant-a');
    const second = await service.sendPending('tenant-a');
    expect(second).toEqual({ considered: 0, sent: 0, failed: 0 });
    expect(transport.messages).toHaveLength(1);
  });
});
