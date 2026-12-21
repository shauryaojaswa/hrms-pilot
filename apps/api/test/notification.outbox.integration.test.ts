/**
 * The notification outbox, end to end, against the live Postgres.
 *
 * The defect this file is about: `LoggingNotificationTransport` logged the
 * message and returned `{ providerMessageId: 'log-<id>' }` - a REPORTED
 * DELIVERY for a message that was never sent - and it was the DEFAULT
 * binding in production. Every notification was recorded as SENT and nothing
 * was ever delivered. Behind it sat a second gap: `sendPending()` was only
 * reachable from an HTTP endpoint, so in production nothing drained the
 * notification outbox on a schedule.
 *
 * What is proved here:
 *
 *   - a deployment with no provider does NOT leave a notification looking
 *     delivered: the row stays QUEUED, `sent_at` is NULL, and the refusal
 *     names what is missing;
 *   - a genuine delivery failure is DISTINGUISHABLE from a configuration
 *     refusal: one is dead (FAILED), the other is still owed (QUEUED);
 *   - the outbox really drains, and a second drain does not send the same
 *     notification twice;
 *   - the worker drains the outbox across tenants, through the one
 *     cross-tenant door (`claim_pending_notifications`);
 *   - tenant A's notification is never delivered in tenant B's context - not
 *     read, not sent, not marked.
 *
 * Requires: docker compose -f db/docker-compose.yml up -d
 *           npm run db:migrate
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { NestFactory } from '@nestjs/core';
import type { INestApplication } from '@nestjs/common';
import pg from 'pg';
import { AppModule } from '../src/app.module.js';
import { DatabaseService } from '../src/db/database.service.js';
import { NotificationService } from '../src/notifications/notification.service.js';
import { NotificationOutbox } from '../src/notifications/notification-outbox.js';
import {
  NotificationConfigurationError,
  NotificationDeliveryError,
} from '../src/notifications/notification-errors.js';
import type {
  NotificationMessage,
  NotificationTransport,
} from '../src/notifications/notification-transport.js';
import { WorkerDatabase, drainNotificationOutbox } from '../../worker/src/main.js';
import { testUserId } from './test-ids.js';

const OWNER_URL = process.env.DATABASE_URL ?? 'postgres://postgres:hrms_dev_only@localhost:55432/hrms';
const APP_URL =
  process.env.APP_DATABASE_URL ?? 'postgres://hrms_app:hrms_app_dev_only@localhost:55432/hrms';

const owner = new pg.Client({ connectionString: OWNER_URL });
/** The app role, with NO tenant context: this is what RLS must hide. */
const appRole = new pg.Client({ connectionString: APP_URL });
const workerDb = new WorkerDatabase(APP_URL, { queue: `notification.test.${Date.now()}` });

let app: INestApplication;
let baseUrl: string;
let db: DatabaseService;
const tenants: string[] = [];

/** A transport that records what it was asked to send. */
class RecordingTransport implements NotificationTransport {
  readonly name = 'recording';
  readonly messages: NotificationMessage[] = [];
  failWith: Error | null = null;

  async send(message: NotificationMessage): Promise<{ providerMessageId?: string }> {
    if (this.failWith) throw this.failWith;
    this.messages.push(message);
    return { providerMessageId: `p-${message.id}` };
  }
}

/** A transport that refuses because the deployment cannot deliver. */
class RefusingTransport implements NotificationTransport {
  readonly name = 'refusing';
  readonly reason = 'no notification provider is configured: set NOTIFICATION_PROVIDER';

  async send(): Promise<{ providerMessageId?: string }> {
    throw new NotificationConfigurationError(this.reason);
  }
}

interface NotificationRow {
  id: string;
  status: string;
  error: string | null;
  sent_at: Date | null;
  recipient: string;
}

async function newTenant(label: string): Promise<string> {
  const name = `it_notif_${label}_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  const id = (await owner.query(`SELECT provision_tenant($1) AS id`, [name])).rows[0].id;
  tenants.push(id);
  return id;
}

async function rowOf(tenantId: string, id: string): Promise<NotificationRow> {
  const rows = await owner.query<NotificationRow>(
    `SELECT id, status, error, sent_at, recipient FROM notifications WHERE tenant_id = $1 AND id = $2`,
    [tenantId, id],
  );
  return rows.rows[0]!;
}

async function rowsOf(tenantId: string): Promise<NotificationRow[]> {
  const rows = await owner.query<NotificationRow>(
    `SELECT id, status, error, sent_at, recipient FROM notifications WHERE tenant_id = $1 ORDER BY created_at, id`,
    [tenantId],
  );
  return rows.rows;
}

async function call(
  path: string,
  options: {
    method?: string;
    tenantId?: string;
    userId?: string;
    roles?: string[];
    body?: unknown;
  } = {},
): Promise<{ status: number; json: any }> {
  const headers: Record<string, string> = { 'content-type': 'application/json' };
  if (options.tenantId) headers['x-tenant-id'] = options.tenantId;
  if (options.userId) headers['x-user-id'] = options.userId;
  if (options.roles) headers['x-roles'] = options.roles.join(',');
  const response = await fetch(`${baseUrl}${path}`, {
    method: options.method ?? 'GET',
    headers,
    body: options.body === undefined ? undefined : JSON.stringify(options.body),
  });
  const text = await response.text();
  return { status: response.status, json: text.length > 0 ? JSON.parse(text) : null };
}

beforeAll(async () => {
  // The deployment under test has NO provider: that is the state the defect
  // lived in, and the state the deployed stack is in.
  delete process.env.NOTIFICATION_PROVIDER;
  await owner.connect();
  await appRole.connect();
  app = await NestFactory.create(AppModule, { logger: ['error'] });
  await app.listen(0);
  const address = app.getHttpServer().address();
  baseUrl = `http://127.0.0.1:${address.port}`;
  db = app.get(DatabaseService);
}, 120_000);

afterAll(async () => {
  await app?.close();
  await workerDb.close();
  for (const tenantId of tenants) {
    await owner.query('SELECT purge_tenant($1)', [tenantId]).catch(() => undefined);
  }
  await appRole.end();
  await owner.end();
}, 120_000);

describe('a deployment with no provider', () => {
  it('answers 503, delivers nothing, and leaves the notification owed', async () => {
    const tenantId = await newTenant('noprovider');
    const userId = testUserId(tenantId, 1);
    const service = app.get(NotificationService);
    const queued = await service.queue(tenantId, {
      channel: 'EMAIL',
      recipient: 'asha@example.com',
      subject: 'Payslip',
      body: 'Your payslip is ready.',
      template: 'payslip.published',
      idempotencyKey: 'noprovider:1',
    });

    const res = await call('/v1/notifications/send', {
      method: 'POST',
      tenantId,
      userId,
      roles: ['payroll.export'],
    });

    // The refusal is loud and it names the configuration that is missing.
    expect(res.status).toBe(503);
    expect(String(res.json?.message ?? '')).toMatch(/NOTIFICATION_PROVIDER/);
    expect(res.json?.sent).toBe(0);

    // And nothing looks delivered: the row is still QUEUED, it has no
    // sent_at, and the reason is on the row.
    const row = await rowOf(tenantId, queued.id);
    expect(row.status).toBe('QUEUED');
    expect(row.sent_at).toBeNull();
    expect(row.error).toMatch(/no notification provider is configured/i);
  });

  it('a provider failure is dead, a configuration refusal is still owed', async () => {
    const tenantId = await newTenant('failure');
    const transport = new RecordingTransport();
    const service = new NotificationService(db, transport);

    // The provider was asked and refused the message.
    transport.failWith = new NotificationDeliveryError('the recipient address is invalid');
    const dead = await service.queue(tenantId, {
      channel: 'EMAIL',
      recipient: 'nobody@example.com',
      body: 'This one is refused.',
      idempotencyKey: 'failure:dead',
    });
    const deadOutcome = await service.drainPending(tenantId);
    expect(deadOutcome).toMatchObject({ considered: 1, sent: 0, failed: 1, refused: 0 });
    const deadRow = await rowOf(tenantId, dead.id);
    expect(deadRow.status).toBe('FAILED');
    expect(deadRow.error).toMatch(/recipient address is invalid/);
    expect(deadRow.sent_at).toBeNull();

    // The deployment could not send it at all.
    transport.failWith = new NotificationConfigurationError(
      'the WHATSAPP channel has no provider configured',
    );
    const owed = await service.queue(tenantId, {
      channel: 'WHATSAPP',
      recipient: '+919999999999',
      body: 'This one cannot be sent yet.',
      idempotencyKey: 'failure:owed',
    });
    const refusedOutcome = await service.drainPending(tenantId);
    expect(refusedOutcome).toMatchObject({ considered: 1, sent: 0, failed: 0, refused: 1 });
    expect(refusedOutcome.refusal).toMatch(/WHATSAPP/);
    const owedRow = await rowOf(tenantId, owed.id);
    expect(owedRow.status).toBe('QUEUED');
    expect(owedRow.error).toMatch(/WHATSAPP/);
    expect(owedRow.sent_at).toBeNull();
  });

  it('a refused notification is still owed, and goes out when a provider exists', async () => {
    const tenantId = await newTenant('retry');
    const refusing = new NotificationService(db, new RefusingTransport());
    const queued = await refusing.queue(tenantId, {
      channel: 'EMAIL',
      recipient: 'asha@example.com',
      body: 'Your payslip is ready.',
      idempotencyKey: 'retry:1',
    });

    const refused = await refusing.drainPending(tenantId);
    expect(refused).toMatchObject({ considered: 1, sent: 0, failed: 0, refused: 1 });
    expect(refused.refusal).toMatch(/NOTIFICATION_PROVIDER/);
    expect((await rowOf(tenantId, queued.id)).status).toBe('QUEUED');

    // The row waits for its retry slot (a minute, so the outbox does not
    // hot-loop). The test moves the clock rather than waiting for it.
    await owner.query(
      `UPDATE notifications SET next_attempt_at = now() WHERE tenant_id = $1 AND id = $2`,
      [tenantId, queued.id],
    );

    const transport = new RecordingTransport();
    const working = new NotificationService(db, transport);
    const retried = await working.drainPending(tenantId);
    expect(retried).toMatchObject({ considered: 1, sent: 1, failed: 0, refused: 0 });
    expect(transport.messages).toHaveLength(1);
    const row = await rowOf(tenantId, queued.id);
    expect(row.status).toBe('SENT');
    expect(row.sent_at).not.toBeNull();
    expect(row.error).toBeNull();
  });
});

describe('the outbox drains', () => {
  it('sends the queued notifications, and a second drain sends nothing again', async () => {
    const tenantId = await newTenant('drain');
    const transport = new RecordingTransport();
    const service = new NotificationService(db, transport);
    const first = await service.queue(tenantId, {
      channel: 'EMAIL',
      recipient: 'one@example.com',
      body: 'First.',
      idempotencyKey: 'drain:1',
    });
    const second = await service.queue(tenantId, {
      channel: 'EMAIL',
      recipient: 'two@example.com',
      body: 'Second.',
      idempotencyKey: 'drain:2',
    });

    const outcome = await service.drainPending(tenantId);
    expect(outcome).toMatchObject({ considered: 2, sent: 2, failed: 0, refused: 0 });
    expect(transport.messages.map((m) => m.id).sort()).toEqual([first.id, second.id].sort());

    // A second drain must not send the same notification twice.
    const again = await service.drainPending(tenantId);
    expect(again).toMatchObject({ considered: 0, sent: 0, failed: 0, refused: 0 });
    expect(transport.messages).toHaveLength(2);
    const rows = await rowsOf(tenantId);
    expect(rows).toHaveLength(2);
    expect(rows.every((row) => row.status === 'SENT')).toBe(true);
  });

  it('the worker drains the outbox across tenants, and only once', async () => {
    const tenantA = await newTenant('worker_a');
    const tenantB = await newTenant('worker_b');
    const transport = new RecordingTransport();
    const service = new NotificationService(db, transport);
    const outbox = new NotificationOutbox(workerDb, transport);

    const a = await service.queue(tenantA, {
      channel: 'EMAIL',
      recipient: 'a@example.com',
      body: 'A.',
      idempotencyKey: 'worker:a',
    });
    const b = await service.queue(tenantB, {
      channel: 'EMAIL',
      recipient: 'b@example.com',
      body: 'B.',
      idempotencyKey: 'worker:b',
    });

    // The claim is cross-tenant; the delivery is not. The claim may also pick
    // up another test file's notifications, so the test asserts on ITS rows.
    for (let attempt = 0; attempt < 5; attempt++) {
      await drainNotificationOutbox(workerDb, outbox, 100);
      const rowsA = await rowsOf(tenantA);
      const rowsB = await rowsOf(tenantB);
      if (rowsA.every((row) => row.status === 'SENT') && rowsB.every((row) => row.status === 'SENT')) {
        break;
      }
    }

    expect((await rowOf(tenantA, a.id)).status).toBe('SENT');
    expect((await rowOf(tenantB, b.id)).status).toBe('SENT');
    const sentRecipients = transport.messages.map((m) => m.recipient);
    expect(sentRecipients.filter((r) => r === 'a@example.com')).toHaveLength(1);
    expect(sentRecipients.filter((r) => r === 'b@example.com')).toHaveLength(1);

    // A second drain must not send the same notification twice.
    await drainNotificationOutbox(workerDb, outbox, 100);
    const afterRecipients = transport.messages.map((m) => m.recipient);
    expect(afterRecipients.filter((r) => r === 'a@example.com')).toHaveLength(1);
    expect(afterRecipients.filter((r) => r === 'b@example.com')).toHaveLength(1);
  });
});

describe('tenant isolation', () => {
  it('tenant A\'s notification is never delivered in tenant B\'s context', async () => {
    const tenantA = await newTenant('iso_a');
    const tenantB = await newTenant('iso_b');
    const transport = new RecordingTransport();
    const service = new NotificationService(db, transport);
    const outbox = new NotificationOutbox(db, transport);

    const queued = await service.queue(tenantA, {
      channel: 'EMAIL',
      recipient: 'a@example.com',
      body: 'A only.',
      idempotencyKey: 'iso:a',
    });

    // Tenant B's drain sees nothing: the row is not in B's context.
    const bOutcome = await outbox.drain(tenantB);
    expect(bOutcome).toMatchObject({ considered: 0, sent: 0, failed: 0, refused: 0 });

    // And B cannot send it either, not even by naming its id.
    const skipped = await outbox.sendClaimed(tenantB, queued.id, 'worker-test');
    expect(skipped).toBe('skipped');
    expect(transport.messages).toHaveLength(0);

    // Tenant A's row is untouched by all of that.
    const row = await rowOf(tenantA, queued.id);
    expect(row.status).toBe('QUEUED');
    expect(row.sent_at).toBeNull();

    // When A drains it, it goes to A's recipient, once.
    const aOutcome = await outbox.drain(tenantA);
    expect(aOutcome).toMatchObject({ considered: 1, sent: 1 });
    expect(transport.messages).toHaveLength(1);
    expect(transport.messages[0]!.id).toBe(queued.id);
    expect(transport.messages[0]!.recipient).toBe('a@example.com');
    expect((await rowOf(tenantA, queued.id)).status).toBe('SENT');
  });

  it('the app role sees no notification at all without a tenant context', async () => {
    const tenantId = await newTenant('rls');
    const service = new NotificationService(db, new RecordingTransport());
    await service.queue(tenantId, {
      channel: 'EMAIL',
      recipient: 'hidden@example.com',
      body: 'Hidden.',
      idempotencyKey: 'rls:1',
    });

    // The owner sees it.
    const asOwner = await owner.query<{ n: number }>(
      `SELECT count(*)::int AS n FROM notifications WHERE tenant_id = $1`,
      [tenantId],
    );
    expect(asOwner.rows[0]!.n).toBe(1);

    // The app role, with no tenant context, sees nothing - not even the row
    // it could name by id.
    const asApp = await appRole.query<{ n: number }>(
      `SELECT count(*)::int AS n FROM notifications WHERE tenant_id = $1`,
      [tenantId],
    );
    expect(asApp.rows[0]!.n).toBe(0);
  });
});
