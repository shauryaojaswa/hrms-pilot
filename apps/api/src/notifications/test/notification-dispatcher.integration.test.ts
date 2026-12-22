/**
 * The notification dispatcher, end to end, against the live Postgres.
 *
 * What is proved here:
 *
 *   - a message is QUEUED EXACTLY ONCE: the same event, produced twice,
 *     lands on ONE outbox row;
 *   - a category the person turned OFF is not sent at all;
 *   - the person's CHANNEL is honoured, and the fallback is reported rather
 *     than hidden;
 *   - the person's TIMING is honoured: a daily message is queued but is not
 *     due yet.
 *
 * The messages go through the EXISTING outbox (`notifications`), which the
 * worker already drains - there is no second queue here.
 *
 * Requires: docker compose -f db/docker-compose.yml up -d
 *           npm run db:migrate
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { NestFactory } from '@nestjs/core';
import { Module } from '@nestjs/common';
import type { INestApplication } from '@nestjs/common';
import { APP_FILTER } from '@nestjs/core';
import pg from 'pg';
import { AuthModule } from '../../auth/auth.module.js';
import { DatabaseModule } from '../../db/database.module.js';
import { IdempotencyModule } from '../../idempotency/idempotency.module.js';
import { NotificationsModule } from '../../notifications/notifications.module.js';
import { RateLimitModule } from '../../ratelimit/rate-limit.module.js';
import { SessionModule } from '../../session/session.module.js';
import { HttpExceptionFilter } from '../../common/error.filter.js';
import { testUserId } from '../../../test/test-ids.js';

@Module({
  imports: [
    DatabaseModule,
    IdempotencyModule,
    SessionModule,
    RateLimitModule,
    AuthModule,
    NotificationsModule,
  ],
  providers: [{ provide: APP_FILTER, useClass: HttpExceptionFilter }],
})
class NotificationsTestModule {}

const OWNER_URL = process.env.DATABASE_URL ?? 'postgres://postgres:hrms_dev_only@localhost:55432/hrms';
const owner = new pg.Client({ connectionString: OWNER_URL });

let app: INestApplication;
let baseUrl: string;
let tenant: string;
let userId: string;

async function call(
  path: string,
  options: { method?: string; body?: unknown } = {},
): Promise<{ status: number; json: any }> {
  const headers: Record<string, string> = {
    'content-type': 'application/json',
    'x-tenant-id': tenant,
    'x-user-id': userId,
    'x-roles': 'hr.write',
  };
  const response = await fetch(`${baseUrl}${path}`, {
    method: options.method ?? 'GET',
    headers,
    body: options.body === undefined ? undefined : JSON.stringify(options.body),
  });
  const text = await response.text();
  return { status: response.status, json: text.length > 0 ? JSON.parse(text) : null };
}

async function notificationRows(): Promise<any[]> {
  const rows = await owner.query(
    `SELECT id, channel, recipient, subject, body, template, status, idempotency_key, next_attempt_at
       FROM notifications WHERE tenant_id = $1 ORDER BY created_at, id`,
    [tenant],
  );
  return rows.rows;
}

const PAYLOAD = {
  employeeName: 'Asha Rao',
  decision: 'APPROVED',
  leaveTypeName: 'Casual leave',
  days: 2,
  period: '12-13 Apr 2026',
  reason: null,
};

beforeAll(async () => {
  await owner.connect();
  tenant = (await owner.query(`SELECT provision_tenant('it_notif_dispatch') AS id`)).rows[0].id;
  userId = testUserId(tenant, 1);
  await owner.query(
    `INSERT INTO users (id, tenant_id, email, full_name, status) VALUES ($1,$2,$3,'Asha Rao','ACTIVE')`,
    [userId, tenant, 'asha@example.com'],
  );
  await owner.query(
    `INSERT INTO memberships (tenant_id, user_id, roles, scopes) VALUES ($1,$2,'{}','{}'::jsonb)`,
    [tenant, userId],
  );

  app = await NestFactory.create(NotificationsTestModule, { logger: ['error'] });
  await app.listen(0);
  const address = app.getHttpServer().address();
  baseUrl = `http://127.0.0.1:${address.port}`;
}, 120_000);

afterAll(async () => {
  await app?.close();
  await owner.query('SELECT purge_tenant($1)', [tenant]).catch(() => undefined);
  await owner.end();
}, 120_000);

describe('a notification is queued exactly once', () => {
  it('the same event, produced twice, lands on ONE outbox row', async () => {
    const first = await call('/v1/notifications/dispatch', {
      method: 'POST',
      body: {
        category: 'LEAVE_DECIDED',
        recipientUserId: userId,
        subjectId: '11111111-2222-4333-8444-555555555555',
        event: 'APPROVED',
        payload: PAYLOAD,
      },
    });
    expect(first.status).toBe(201);
    expect(first.json.queued).toBe(true);
    expect(first.json.deduplicated).toBe(false);

    const second = await call('/v1/notifications/dispatch', {
      method: 'POST',
      body: {
        category: 'LEAVE_DECIDED',
        recipientUserId: userId,
        subjectId: '11111111-2222-4333-8444-555555555555',
        event: 'APPROVED',
        payload: PAYLOAD,
      },
    });
    expect(second.status).toBe(201);
    expect(second.json.queued).toBe(true);
    expect(second.json.deduplicated).toBe(true);
    expect(second.json.notificationId).toBe(first.json.notificationId);

    const rows = await notificationRows();
    expect(rows).toHaveLength(1);
    expect(rows[0].template).toBe('LEAVE_DECIDED');
    expect(rows[0].recipient).toBe('asha@example.com');
    expect(rows[0].channel).toBe('EMAIL');
    expect(rows[0].status).toBe('QUEUED');
    // The message says what happened, in words.
    expect(rows[0].subject).toBe('Casual leave approved');
    expect(rows[0].body).toMatch(/2 days/);
    expect(rows[0].body).not.toMatch(/APPROVED/);
  });

  it('a different event about the same request is a different message', async () => {
    const res = await call('/v1/notifications/dispatch', {
      method: 'POST',
      body: {
        category: 'LEAVE_DECIDED',
        recipientUserId: userId,
        subjectId: '11111111-2222-4333-8444-555555555555',
        event: 'REJECTED',
        payload: { ...PAYLOAD, decision: 'REJECTED', reason: 'The dates clash with the release week' },
      },
    });
    expect(res.status).toBe(201);
    expect(res.json.queued).toBe(true);
    expect(res.json.deduplicated).toBe(false);
    const rows = await notificationRows();
    expect(rows).toHaveLength(2);
    expect(rows[1].body).toMatch(/The dates clash with the release week/);
  });
});

describe('the person decides what they hear about', () => {
  it('a category that is turned off is not sent', async () => {
    const off = await call('/v1/notifications/preferences', {
      method: 'PUT',
      body: { preferences: [{ category: 'LEAVE_DECIDED', enabled: false }] },
    });
    expect(off.status).toBe(200);
    const leave = off.json.items.find((item: any) => item.category === 'LEAVE_DECIDED');
    expect(leave.enabled).toBe(false);

    const res = await call('/v1/notifications/dispatch', {
      method: 'POST',
      body: {
        category: 'LEAVE_DECIDED',
        recipientUserId: userId,
        subjectId: '22222222-2222-4333-8444-555555555555',
        event: 'APPROVED',
        payload: PAYLOAD,
      },
    });
    expect(res.status).toBe(201);
    expect(res.json.queued).toBe(false);
    expect(res.json.reason).toMatch(/turned/i);
    // And nothing was queued.
    expect(await notificationRows()).toHaveLength(2);
  });

  it('the channel is honoured, and the fallback is said out loud', async () => {
    // SMS is chosen, but there is no phone number on file.
    const on = await call('/v1/notifications/preferences', {
      method: 'PUT',
      body: { preferences: [{ category: 'LEAVE_DECIDED', enabled: true, channel: 'SMS' }] },
    });
    expect(on.status).toBe(200);

    const res = await call('/v1/notifications/dispatch', {
      method: 'POST',
      body: {
        category: 'LEAVE_DECIDED',
        recipientUserId: userId,
        subjectId: '33333333-2222-4333-8444-555555555555',
        event: 'APPROVED',
        payload: PAYLOAD,
      },
    });
    expect(res.status).toBe(201);
    expect(res.json.queued).toBe(true);
    // The channel actually used is reported, not hidden.
    expect(res.json.channel).toBe('EMAIL');
    const rows = await notificationRows();
    expect(rows).toHaveLength(3);
    expect(rows[2].channel).toBe('EMAIL');
  });

  it('a daily message is queued, but it is not due yet', async () => {
    const daily = await call('/v1/notifications/preferences', {
      method: 'PUT',
      body: { preferences: [{ category: 'LEAVE_DECIDED', enabled: true, channel: 'EMAIL', when: 'DAILY' }] },
    });
    expect(daily.status).toBe(200);
    const preference = daily.json.items.find((item: any) => item.category === 'LEAVE_DECIDED');
    expect(preference.when).toBe('DAILY');
    expect(preference.whenLabel).toBe('Once a day (9:00 am IST)');

    const res = await call('/v1/notifications/dispatch', {
      method: 'POST',
      body: {
        category: 'LEAVE_DECIDED',
        recipientUserId: userId,
        subjectId: '44444444-2222-4333-8444-555555555555',
        event: 'APPROVED',
        payload: PAYLOAD,
      },
    });
    expect(res.status).toBe(201);
    expect(res.json.queued).toBe(true);
    expect(res.json.when).toBe('DAILY');

    const rows = await notificationRows();
    expect(rows).toHaveLength(4);
    const due = new Date(rows[3].next_attempt_at).getTime();
    expect(due).toBeGreaterThan(Date.now());
  });

  it('the preferences are readable, and every category is there', async () => {
    const res = await call('/v1/notifications/preferences');
    expect(res.status).toBe(200);
    expect(res.json.items).toHaveLength(6);
    expect(res.json.items.map((item: any) => item.category)).toEqual([
      'LEAVE_DECIDED',
      'REGULARIZATION_DECIDED',
      'PAYROLL_READY_FOR_APPROVAL',
      'PAYSLIP_RELEASED',
      'DOCUMENT_PENDING',
      'DECLARATION_WINDOW',
    ]);
    // Every category says what it is, in words.
    for (const item of res.json.items) {
      expect(typeof item.label).toBe('string');
      expect(item.label.length).toBeGreaterThan(0);
      expect(typeof item.description).toBe('string');
    }
  });
});
