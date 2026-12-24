/**
 * Optional invite-email delivery (`POST /v1/employees/:id/invites`).
 *
 * Proved end-to-end over real HTTP against the real database (with only the
 * email transport stubbed, at the transport seam):
 *   - default `{}` issues a code with NO `emailDelivery` key and sends no mail;
 *   - `{ sendEmail: true }` sends AFTER commit to the employee's email on file,
 *     carries the code in the plain-text body (never the URL), returns
 *     `SENT` + providerMessageId on acceptance, and writes an audit row that
 *     holds ONLY the status (never the code);
 *   - delivery failures (even an error whose text echoes the code or body) and
 *     configuration refusals still return HTTP 201 with `code`, with
 *     `emailDelivery.status === 'FAILED'` and a safe message;
 *   - non-boolean `sendEmail` is 400 before any insert; missing `hr.write` is
 *     403; an employee without an email is still 400.
 *
 * NOTE on Nest test bootstrap: `@nestjs/testing` is not installed in this
 * workspace, so the app is booted with `NestFactory.create(AppModule)` (like
 * `employee-invite.integration.test.ts`) and the transport is replaced on the
 * singleton `InvitesService` that `EmployeeInvitesController` actually uses
 * (asserted below). Every assertion below is driven by HTTP responses and
 * `sendSpy` calls, proving the real request path uses the stub.
 */
import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { NestFactory } from '@nestjs/core';
import type { INestApplication } from '@nestjs/common';
import pg from 'pg';
import { AppModule } from '../src/app.module.js';
import { EmployeeInvitesController } from '../src/invites/invites.controller.js';
import { InvitesService } from '../src/invites/invites.service.js';
import { NotificationConfigurationError, NotificationDeliveryError } from '../src/notifications/notification-errors.js';
import type {
  NotificationMessage,
  NotificationTransport,
} from '../src/notifications/notification-transport.js';

const OWNER_URL =
  process.env.DATABASE_URL ?? 'postgres://postgres:hrms_dev_only@localhost:55432/hrms';
const owner = new pg.Client({ connectionString: OWNER_URL });

const EMPLOYEE_EMAIL = 'emp1@example.test';
const WEB_URL = 'https://hrms-invite-it.example.test';

let app: INestApplication;
let baseUrl: string;
let tenantId: string;
let locationId: string;
let employeeWithEmail: string;
let employeeNoEmail: string;
let savedWebAppUrl: string | undefined;

const sendSpy = vi.fn<(message: NotificationMessage) => Promise<{ providerMessageId?: string }>>();
const stubTransport: NotificationTransport = {
  name: 'stub-email-transport',
  send: (message) => sendSpy(message),
};

async function call(
  path: string,
  options: { method?: string; roles?: string[]; body?: unknown; userId?: string } = {},
): Promise<{ status: number; json: any; text: string }> {
  const headers: Record<string, string> = {
    'x-tenant-id': tenantId,
    'x-user-id': options.userId ?? randomUUID(),
    'x-roles': (options.roles ?? ['hr.view', 'hr.write']).join(','),
  };
  if (options.body !== undefined) headers['content-type'] = 'application/json';
  const response = await fetch(`${baseUrl}${path}`, {
    method: options.method ?? 'GET',
    headers,
    body: options.body === undefined ? undefined : JSON.stringify(options.body),
  });
  const text = await response.text();
  let json: any = null;
  if (text) {
    try {
      json = JSON.parse(text);
    } catch {
      json = null;
    }
  }
  return { status: response.status, json, text };
}

function issue(employeeId: string, body: unknown, roles?: string[]) {
  return call(`/v1/employees/${employeeId}/invites`, {
    method: 'POST',
    body,
    ...(roles ? { roles } : {}),
  });
}

async function expectNoCodeInAudit(codes: string[]) {
  const r = await owner.query(
    `SELECT action, COALESCE(before::text, '') AS b, COALESCE(after::text, '') AS a
       FROM audit_log WHERE tenant_id = $1`,
    [tenantId],
  );
  for (const row of r.rows) {
    const text = `${row.action} ${row.b} ${row.a}`;
    for (const code of codes) {
      expect(text).not.toContain(code);
      expect(text).not.toContain(code.replace(/-/g, ''));
    }
  }
}

beforeAll(async () => {
  await owner.connect();
  savedWebAppUrl = process.env.WEB_APP_URL;
  process.env.WEB_APP_URL = WEB_URL;

  tenantId = (await owner.query(`SELECT provision_tenant('it_inv_eml_a') AS id`)).rows[0].id;
  const entityId = (
    await owner.query(
      `INSERT INTO legal_entities (tenant_id, name) VALUES ($1, 'Invite Email Entity') RETURNING id`,
      [tenantId],
    )
  ).rows[0].id;
  locationId = (
    await owner.query(
      `INSERT INTO work_locations (tenant_id, entity_id, name, state_code)
       VALUES ($1, $2, 'Invite Email Loc', 'MH') RETURNING id`,
      [tenantId, entityId],
    )
  ).rows[0].id;

  app = await NestFactory.create(AppModule, { logger: ['error'] });

  // Bind the stub transport to the exact InvitesService singleton the HTTP
  // controller dispatches to.
  const service = app.get(InvitesService);
  const controller = app.get(EmployeeInvitesController);
  expect((controller as unknown as { invites: unknown }).invites).toBe(service);
  (service as unknown as { mailer?: NotificationTransport }).mailer = stubTransport;

  await app.listen(0, '127.0.0.1');
  baseUrl = `http://127.0.0.1:${(app.getHttpServer().address() as { port: number }).port}`;

  const createdOne = await call('/v1/employees', {
    method: 'POST',
    body: {
      employeeCode: 'EML-001',
      fullName: 'Invite Email Employee One',
      locationId,
      email: EMPLOYEE_EMAIL,
    },
  });
  expect(createdOne.status).toBe(201);
  employeeWithEmail = createdOne.json.id as string;

  const createdNoEmail = await call('/v1/employees', {
    method: 'POST',
    body: {
      employeeCode: 'EML-002',
      fullName: 'Invite Email No Address',
      locationId,
    },
  });
  expect(createdNoEmail.status).toBe(201);
  employeeNoEmail = createdNoEmail.json.id as string;
}, 60_000);

beforeEach(() => {
  sendSpy.mockReset();
});

afterAll(async () => {
  await app?.close();
  await owner.query(
    `DELETE FROM rate_limit_buckets WHERE bucket NOT IN ('invite', 'invite_code') AND key LIKE $1`,
    [`t:${tenantId}:%`],
  ).catch(() => undefined);
  await owner.query(`SELECT purge_tenant($1)`, [tenantId]).catch(() => undefined);
  await owner.end().catch(() => undefined);
  if (savedWebAppUrl === undefined) delete process.env.WEB_APP_URL;
  else process.env.WEB_APP_URL = savedWebAppUrl;
}, 60_000);

describe('optional invite email delivery', () => {
  it('default issue ({} body) returns exactly { invite, code } with no emailDelivery and sends nothing', async () => {
    const r = await issue(employeeWithEmail, {});
    expect(r.status).toBe(201);
    expect(r.json.code).toMatch(/^[0-9A-Z]{4}(-[0-9A-Z]{4}){5}$/);
    expect(r.json.invite?.id).toBeTruthy();
    expect('emailDelivery' in r.json).toBe(false);
    expect(Object.keys(r.json).sort()).toEqual(['code', 'invite']);
    expect(sendSpy).not.toHaveBeenCalled();
    await expectNoCodeInAudit([r.json.code]);
  });

  it('sendEmail: true sends the code to the employee email after commit, reports SENT, and audits only status', async () => {
    sendSpy.mockResolvedValueOnce({ providerMessageId: 'ses-123' });

    const r = await issue(employeeWithEmail, { sendEmail: true });
    expect(r.status).toBe(201);
    const code = r.json.code as string;
    expect(code).toMatch(/^[0-9A-Z]{4}(-[0-9A-Z]{4}){5}$/);
    expect(r.json.emailDelivery).toEqual({ status: 'SENT', providerMessageId: 'ses-123' });

    expect(sendSpy).toHaveBeenCalledTimes(1);
    const message = sendSpy.mock.calls[0]![0];
    expect(message.recipient).toBe(EMPLOYEE_EMAIL);
    expect(message.subject).toBe('Your employee sign-in invite');
    expect(message.channel).toBe('EMAIL');
    expect(message.template).toBe('employee_invite');
    expect(message.id).toBe(r.json.invite.id);
    expect(message.body).toContain(code);
    expect(message.body).toContain('Have an invite code?');
    expect(message.body).toContain(`https://hrms-invite-it.example.test/login`);
    expect(message.body).toContain(`This invite expires on ${r.json.invite.expiresAt}`);
    expect(message.body).not.toContain('html');

    // The code was never persisted anywhere - neither in employee_invites nor
    // in ANY audit row (issued or email_delivery).
    const invites = await owner.query(
      `SELECT * FROM employee_invites WHERE tenant_id = $1 AND id = $2`,
      [tenantId, r.json.invite.id],
    );
    expect(JSON.stringify(invites.rows)).not.toContain(code);
    expect(JSON.stringify(invites.rows)).not.toContain(code.replace(/-/g, ''));

    const emailAudits = await owner.query(
      `SELECT after FROM audit_log
        WHERE tenant_id = $1 AND action = 'employee_invite.email_delivery' AND entity_id = $2`,
      [tenantId, r.json.invite.id],
    );
    expect(emailAudits.rows).toHaveLength(1);
    expect(emailAudits.rows[0].after).toEqual({ status: 'SENT' });

    // Unchanged employee_invite.issued audit row is still present and clean.
    const issuedAudits = await owner.query(
      `SELECT action, after FROM audit_log
        WHERE tenant_id = $1 AND action = 'employee_invite.issued' AND entity_id = $2`,
      [tenantId, r.json.invite.id],
    );
    expect(issuedAudits.rows).toHaveLength(1);
    await expectNoCodeInAudit([code]);
  });

  it('sendEmail: true with a delivery error echoing code and body still returns 201 + code, FAILED, safe reason, clean audit', async () => {
    const echoMarker = 'RAW-BODY-LEAK-MARKER-7744';
    sendSpy.mockImplementationOnce(async (message) => {
      throw new NotificationDeliveryError(`550 rejected ${echoMarker} code=${message.body.split(' ').pop()}`);
    });

    const r = await issue(employeeWithEmail, { sendEmail: true });
    expect(r.status).toBe(201);
    const code = r.json.code as string;
    expect(code).toBeTruthy();
    expect(r.json.emailDelivery?.status).toBe('FAILED');
    expect(r.json.emailDelivery?.providerMessageId).toBeUndefined();
    expect(typeof r.json.emailDelivery?.message).toBe('string');
    expect(r.json.emailDelivery.message).not.toContain(code);
    expect(r.json.emailDelivery.message).not.toContain(code.replace(/-/g, ''));
    expect(r.json.emailDelivery.message).not.toContain(echoMarker);
    expect(r.text).not.toContain(echoMarker);

    const emailAudits = await owner.query(
      `SELECT before, after FROM audit_log
        WHERE tenant_id = $1 AND action = 'employee_invite.email_delivery' AND entity_id = $2`,
      [tenantId, r.json.invite.id],
    );
    expect(emailAudits.rows).toHaveLength(1);
    expect(emailAudits.rows[0].after).toEqual({ status: 'FAILED' });
    expect(JSON.stringify(emailAudits.rows[0])).not.toContain(echoMarker);
    await expectNoCodeInAudit([code]);
  });

  it('sendEmail: true with NotificationConfigurationError (no SMTP configured) still returns 201 + code and FAILED', async () => {
    sendSpy.mockRejectedValueOnce(
      new NotificationConfigurationError('SMTP_HOST is not set (NOTIFICATION_PROVIDER=smtp)'),
    );

    const r = await issue(employeeWithEmail, { sendEmail: true });
    expect(r.status).toBe(201);
    expect(r.json.code).toBeTruthy();
    expect(r.json.emailDelivery?.status).toBe('FAILED');
    expect(r.json.emailDelivery?.message).toContain('SMTP_HOST');
    expect(r.json.emailDelivery?.message).not.toContain(r.json.code);
    await expectNoCodeInAudit([r.json.code]);
  });

  it('sendEmail: true without WEB_APP_URL omits the login URL but still includes code and instructions', async () => {
    const prev = process.env.WEB_APP_URL;
    delete process.env.WEB_APP_URL;
    sendSpy.mockResolvedValueOnce({});
    try {
      const r = await issue(employeeWithEmail, { sendEmail: true });
      expect(r.status).toBe(201);
      expect(r.json.emailDelivery).toEqual({ status: 'SENT' });
      const body = sendSpy.mock.calls[0]![0].body;
      expect(body).toContain(r.json.code);
      expect(body).not.toContain('/login');
    } finally {
      if (prev !== undefined) process.env.WEB_APP_URL = prev;
    }
  });

  it('non-boolean sendEmail is refused with 400 BEFORE any invite row is inserted', async () => {
    for (const bad of ['yes', 1, 0, null, {}]) {
      const before = await owner.query(
        `SELECT count(*)::int AS n FROM employee_invites WHERE tenant_id = $1`,
        [tenantId],
      );
      const r = await issue(employeeWithEmail, { sendEmail: bad });
      expect(r.status, `sendEmail=${JSON.stringify(bad)}`).toBe(400);
      const after = await owner.query(
        `SELECT count(*)::int AS n FROM employee_invites WHERE tenant_id = $1`,
        [tenantId],
      );
      expect(after.rows[0].n).toBe(before.rows[0].n);
    }
    expect(sendSpy).not.toHaveBeenCalled();
  });

  it('missing hr.write role is 403 and no invite is minted or emailed', async () => {
    const r = await issue(employeeWithEmail, { sendEmail: true }, ['hr.view']);
    expect(r.status).toBe(403);
    expect(sendSpy).not.toHaveBeenCalled();
  });

  it('employee with no email on file still fails with 400 and nothing is sent', async () => {
    const r = await issue(employeeNoEmail, { sendEmail: true });
    expect(r.status).toBe(400);
    expect(sendSpy).not.toHaveBeenCalled();
  });
});
