/**
 * THE EMPLOYEE INVITE (design §3.1, "Account provisioning").
 *
 * The properties this file proves:
 *
 *   1. an invite is minted for ONE employee of ONE tenant, and the row
 *      holds a HASH - never the code;
 *   2. a redemption creates the membership binding, and the redeemer never
 *      chooses which employee they are;
 *   3. an invite is SINGLE USE;
 *   4. an invite EXPIRES;
 *   5. an invite refuses a redeemer who is already bound elsewhere, and a
 *      code presented for a different email address;
 *   6. an unexpired, unredeemed invite cannot be guessed: the attempts are
 *      counted (rate limited) and audited;
 *   7. an account with no employee gets a clear message, never a 500;
 *   8. the admin side shows the verification state, the override state and
 *      the account state;
 *   9. the three gates are never collapsed into one word.
 *
 * The Cognito round trip is stubbed at two points - the token exchange and
 * the token verification - and nothing else is mocked: the invite, the
 * pending request, the session, the membership and the audit chain are the
 * real ones, against the real database.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { NestFactory } from '@nestjs/core';
import type { INestApplication } from '@nestjs/common';
import pg from 'pg';
import { AppModule } from '../src/app.module.js';
import { AuthService } from '../src/auth/auth.service.js';
import { SessionService } from '../src/session/session.service.js';
import { rateLimitMiddleware } from '../src/ratelimit/rate-limit.middleware.js';
import { RateLimitService } from '../src/ratelimit/rate-limit.service.js';
import { trustOneProxyHop } from '../src/common/proxy.js';
import { hashInviteCode, normalizeInviteCode } from '../src/invites/invite-code.js';
import { testUserId } from './test-ids.js';

const OWNER_URL =
  process.env.DATABASE_URL ?? 'postgres://postgres:hrms_dev_only@localhost:55432/hrms';
const owner = new pg.Client({ connectionString: OWNER_URL });

/**
 * This file's own client address.
 *
 * The invite buckets are keyed by IP, and the address is unique per run, so
 * this file's flood is its own. It works because the app trusts one proxy
 * hop, exactly as the deployed API does.
 */
const CLIENT_IP = `203.0.113.${1 + (Math.floor(Math.random() * 250) % 250)}`;

let app: INestApplication;
let baseUrl: string;
let tenantA: string;
let tenantB: string;

let ADMIN_A: string;
let CHECKER_A: string;
let EMPLOYEE_USER: string;
let OTHER_EMPLOYEE_USER: string;
let NOBODY: string;
let NEWCOMER: string;
let NEWCOMER_B: string;

let employeeA: string;
let employeeB: string;
let employeeNoEmail: string;
/** An employee with an email address and NO account yet. */
let employeeFresh: string;
/** An employee of ANOTHER tenant. */
let employeeOtherTenant: string;

/** The identity the stubbed identity provider will answer with. */
let identity: { sub: string; email: string } = { sub: '', email: '' };

async function rows(sql: string, params: unknown[] = []) {
  const r = await owner.query(sql, params);
  return r.rows;
}

async function call(
  path: string,
  options: {
    method?: string;
    tenantId?: string;
    userId?: string;
    roles?: string[];
    body?: unknown;
    cookie?: string;
    clientIp?: string;
  } = {},
): Promise<{ status: number; json: any; text: string; headers: Headers }> {
  const headers: Record<string, string> = {};
  if (options.tenantId) headers['x-tenant-id'] = options.tenantId;
  if (options.userId) headers['x-user-id'] = options.userId;
  if (options.roles) headers['x-roles'] = options.roles.join(',');
  if (options.cookie) headers['cookie'] = options.cookie;
  if (options.clientIp) headers['x-forwarded-for'] = options.clientIp;
  if (options.body !== undefined) headers['content-type'] = 'application/json';
  const response = await fetch(`${baseUrl}${path}`, {
    method: options.method ?? 'GET',
    headers,
    body: options.body === undefined ? undefined : JSON.stringify(options.body),
    redirect: 'manual',
  });
  const text = await response.text();
  let json: any = null;
  if (text.length > 0) {
    try {
      json = JSON.parse(text);
    } catch {
      json = null;
    }
  }
  return { status: response.status, json, text, headers: response.headers };
}

/** The administrator mints an invite and gets the code back. */
async function issueInvite(employeeId: string): Promise<string> {
  const r = await call(`/v1/employees/${employeeId}/invites`, {
    method: 'POST',
    tenantId: tenantA,
    userId: ADMIN_A,
    roles: ['hr.view', 'hr.write', 'payroll.run'],
    body: {},
  });
  expect(r.status).toBe(201);
  return r.json.code as string;
}

/**
 * One cookie out of a response.
 *
 * `getSetCookie()` is the only correct way to read more than one cookie out
 * of a response - joining them with a comma and splitting on the comma
 * breaks on an `Expires=` attribute.
 */
function cookieFrom(headers: Headers, name: string): string | null {
  const withArray = headers as unknown as { getSetCookie?: () => string[] };
  const list =
    typeof withArray.getSetCookie === 'function'
      ? withArray.getSetCookie()
      : [headers.get('set-cookie') ?? ''];
  for (const raw of list) {
    const first = (raw.split(';')[0] ?? '').trim();
    if (first.startsWith(`${name}=`)) return first;
  }
  return null;
}

/** The employee presents the code and the API starts the sign-in. */
async function join(code: string) {
  return call('/v1/auth/join', {
    method: 'POST',
    body: { code },
    clientIp: CLIENT_IP,
  });
}

/** The identity provider answers, and the callback completes the redemption. */
async function completeSignIn(joined: { headers: Headers; json: any }) {
  const state = new URL(joined.json.authorizationUrl as string).searchParams.get('state');
  const cookie = cookieFrom(joined.headers, 'hrms_oauth_state') ?? '';
  const callback = await call(`/v1/auth/callback?code=stub-code&state=${state}`, { cookie });
  return { callback, cookie, sessionCookie: cookieFrom(callback.headers, 'hrms_session') };
}

beforeAll(async () => {
  await owner.connect();
  tenantA = (await owner.query(`SELECT provision_tenant('it_invite_a') AS id`)).rows[0].id;
  tenantB = (await owner.query(`SELECT provision_tenant('it_invite_b') AS id`)).rows[0].id;

  ADMIN_A = testUserId(tenantA, 1);
  EMPLOYEE_USER = testUserId(tenantA, 2);
  OTHER_EMPLOYEE_USER = testUserId(tenantA, 3);
  NOBODY = testUserId(tenantA, 4);
  NEWCOMER = testUserId(tenantA, 5);
  NEWCOMER_B = testUserId(tenantB, 2);
  // A SECOND administrator: an override is a maker-checker decision, and the
  // person who asks for it may not approve it (master prompt B5).
  CHECKER_A = testUserId(tenantA, 8);

  const entityA = (
    await owner.query(`INSERT INTO legal_entities (tenant_id, name) VALUES ($1,'Entity A') RETURNING id`, [tenantA])
  ).rows[0].id;
  const locA = (
    await owner.query(
      `INSERT INTO work_locations (tenant_id, entity_id, name, state_code) VALUES ($1,$2,'LocA','MH') RETURNING id`,
      [tenantA, entityA],
    )
  ).rows[0].id;
  const entityB = (
    await owner.query(`INSERT INTO legal_entities (tenant_id, name) VALUES ($1,'Entity B') RETURNING id`, [tenantB])
  ).rows[0].id;
  const locB = (
    await owner.query(
      `INSERT INTO work_locations (tenant_id, entity_id, name, state_code) VALUES ($1,$2,'LocB','MH') RETURNING id`,
      [tenantB, entityB],
    )
  ).rows[0].id;

  const addEmployee = async (tenant: string, code: string, name: string, location: string, email: string | null) =>
    (
      await owner.query(
        `INSERT INTO employees (tenant_id, employee_code, full_name, email, date_of_birth, gender, date_of_joining, location_id)
         VALUES ($1,$2,$3,$4,'1990-01-01','MALE','2024-01-01',$5) RETURNING id`,
        [tenant, code, name, email, location],
      )
    ).rows[0].id as string;

  employeeA = await addEmployee(tenantA, 'INV-A', 'Invite Employee A', locA, 'a@it.test');
  employeeB = await addEmployee(tenantA, 'INV-B', 'Invite Employee B', locA, 'b@it.test');
  employeeNoEmail = await addEmployee(tenantA, 'INV-N', 'Invite Employee No Email', locA, null);
  employeeFresh = await addEmployee(tenantA, 'INV-F', 'Invite Employee Fresh', locA, 'fresh@it.test');
  const employeeOtherTenantId = await addEmployee(tenantB, 'INV-BT', 'Invite Employee B Tenant', locB, 'bt@it.test');
  employeeOtherTenant = employeeOtherTenantId;

  // The tenant administrator: hr.write, unrestricted scope.
  await owner.query(
    `INSERT INTO users (id, tenant_id, email, full_name, status) VALUES ($1,$2,$3,'admin','ACTIVE') ON CONFLICT (id) DO NOTHING`,
    [ADMIN_A, tenantA, `${ADMIN_A}@it.test`],
  );
  await owner.query(
    `INSERT INTO memberships (tenant_id, user_id, roles, scopes) VALUES ($1,$2,$3,'{}'::jsonb)`,
    [tenantA, ADMIN_A, ['hr.view', 'hr.write', 'payroll.run']],
  );

  // The second administrator, the CHECKER of an override.
  await owner.query(
    `INSERT INTO users (id, tenant_id, email, full_name, status) VALUES ($1,$2,$3,'checker','ACTIVE') ON CONFLICT (id) DO NOTHING`,
    [CHECKER_A, tenantA, `${CHECKER_A}@it.test`],
  );
  await owner.query(
    `INSERT INTO memberships (tenant_id, user_id, roles, scopes) VALUES ($1,$2,$3,'{}'::jsonb)`,
    [tenantA, CHECKER_A, ['hr.view', 'hr.write', 'payroll.run']],
  );

  // An employee who is already bound, and another employee who is.
  for (const [uid, emp] of [
    [EMPLOYEE_USER, employeeA],
    [OTHER_EMPLOYEE_USER, employeeB],
  ] as Array<[string, string]>) {
    await owner.query(
      `INSERT INTO users (id, tenant_id, email, full_name, status) VALUES ($1,$2,$3,'employee','ACTIVE') ON CONFLICT (id) DO NOTHING`,
      [uid, tenantA, `${uid}@it.test`],
    );
    await owner.query(
      `INSERT INTO memberships (tenant_id, user_id, employee_id, roles, scopes) VALUES ($1,$2,$3,'{}','{}'::jsonb)`,
      [tenantA, uid, emp],
    );
  }

  // NOBODY has a user row but NO membership: the account exists and is not
  // linked to an employee.
  await owner.query(
    `INSERT INTO users (id, tenant_id, email, full_name, status) VALUES ($1,$2,$3,'nobody','ACTIVE') ON CONFLICT (id) DO NOTHING`,
    [NOBODY, tenantA, `${NOBODY}@it.test`],
  );

  // The requirement catalogue of tenant A: one required document, so the
  // checklist has something to be incomplete about.
  await owner.query(
    `INSERT INTO document_requirements (tenant_id, document_type, label, required) VALUES ($1,'MARKSHEET_10','Marksheet 10',true)`,
    [tenantA],
  );
  await owner.query(
    `INSERT INTO document_requirements (tenant_id, document_type, label, required) VALUES ($1,'MARKSHEET_10','Marksheet 10',true)`,
    [tenantB],
  );

  // The identity provider's settings, so the join endpoint can answer with an
  // authorization URL. The token exchange and the token verification are
  // stubbed below - the pool itself is never contacted.
  process.env.COGNITO_DOMAIN = 'https://it.auth.ap-south-1.amazoncognito.com';
  process.env.COGNITO_CLIENT_ID = 'it-client-id';

  app = await NestFactory.create(AppModule, { logger: ['error'] });
  app.use(rateLimitMiddleware(app.get(RateLimitService)));
  trustOneProxyHop(app);
  await app.listen(0);
  baseUrl = `http://127.0.0.1:${app.getHttpServer().address().port}`;

  // The identity provider, stubbed at the two points where it would talk to
  // the network. Everything else - the pending request, the session, the
  // membership, the audit chain - is the real thing.
  const auth = app.get(AuthService);
  (auth as unknown as { verifyTokenRaw: unknown }).verifyTokenRaw = async () => ({
    sub: identity.sub,
    email: identity.email,
  });
  const session = app.get(SessionService);
  (session as unknown as { exchangeCode: unknown }).exchangeCode = async () => ({
    idToken: 'stub-id-token',
  });
}, 60_000);

beforeEach(async () => {
  // Only THIS file's buckets. Deleting the whole table would delete the
  // counters of every other test file running at the same moment.
  await owner.query(
    `DELETE FROM rate_limit_buckets
      WHERE (bucket = 'invite' AND key = $1) OR bucket = 'invite_code'`,
    [`ip:${CLIENT_IP}`],
  );
  identity = { sub: NEWCOMER, email: 'a@it.test' };
});

afterAll(async () => {
  delete process.env.COGNITO_DOMAIN;
  delete process.env.COGNITO_CLIENT_ID;
  await owner.query(
    `DELETE FROM rate_limit_buckets
      WHERE (bucket = 'invite' AND key = $1) OR bucket = 'invite_code'`,
    [`ip:${CLIENT_IP}`],
  );
  await owner.query(`SELECT purge_tenant($1)`, [tenantA]).catch(() => undefined);
  await owner.query(`SELECT purge_tenant($1)`, [tenantB]).catch(() => undefined);
  await app?.close();
  await owner.end();
}, 60_000);

describe('the employee invite', () => {
  it('mints a code, shows it once, and stores only a hash of it', async () => {
    const issued = await call(`/v1/employees/${employeeA}/invites`, {
      method: 'POST',
      tenantId: tenantA,
      userId: ADMIN_A,
      roles: ['hr.view', 'hr.write'],
      body: {},
    });
    expect(issued.status).toBe(201);
    const code = issued.json.code as string;
    expect(code).toMatch(/^[0-9A-Z]{4}(-[0-9A-Z]{4}){5}$/);

    const stored = await rows(
      `SELECT code_hash, status, employee_id, tenant_id FROM employee_invites WHERE tenant_id = $1 AND employee_id = $2`,
      [tenantA, employeeA],
    );
    expect(stored.length).toBe(1);
    // The clear code is nowhere in the row.
    expect(stored[0].code_hash).not.toBe(code);
    expect(stored[0].code_hash).not.toContain(code);
    expect(stored[0].code_hash).toBe(hashInviteCode(normalizeInviteCode(code)!));
    expect(stored[0].status).toBe('PENDING');
    // And it is bound to ONE employee of ONE tenant.
    expect(stored[0].employee_id).toBe(employeeA);
    expect(stored[0].tenant_id).toBe(tenantA);

    // The audit row names the employee and the issuer - and NOT the code.
    const audited = await rows(
      `SELECT action, after FROM audit_log WHERE tenant_id = $1 AND action = 'employee_invite.issued'`,
      [tenantA],
    );
    expect(audited.length).toBe(1);
    expect(JSON.stringify(audited[0].after)).not.toContain(code);
  });

  it('a redemption creates the binding, and the redeemer never chooses the employee', async () => {
    const code = await issueInvite(employeeA);
    const joined = await join(code);
    expect(joined.status).toBe(201);
    // The code is NOT in the URL the browser is sent to.
    expect(joined.json.authorizationUrl).not.toContain(code);

    const { callback } = await completeSignIn(joined);
    expect(callback.status).toBe(302);
    expect(String(callback.headers.get('location'))).not.toContain('error=');

    // The binding exists, and it names the invite's employee.
    const membership = await rows(
      `SELECT employee_id, roles FROM memberships WHERE tenant_id = $1 AND user_id = $2`,
      [tenantA, NEWCOMER],
    );
    expect(membership.length).toBe(1);
    expect(membership[0].employee_id).toBe(employeeA);
    // An employee is not an administrator.
    expect(membership[0].roles).toEqual([]);

    // The invite is consumed.
    const invite = await rows(
      `SELECT status, redeemed_by FROM employee_invites
        WHERE tenant_id = $1 AND employee_id = $2
        ORDER BY created_at DESC LIMIT 1`,
      [tenantA, employeeA],
    );
    expect(invite[0].status).toBe('REDEEMED');
    expect(invite[0].redeemed_by).toBe(NEWCOMER);

    // And the redemption is on the record.
    const audited = await rows(
      `SELECT action FROM audit_log WHERE tenant_id = $1 AND action = 'employee_invite.redeemed'`,
      [tenantA],
    );
    expect(audited.length).toBe(1);
  });

  it('the redeemed account can sign in to the product', async () => {
    const code = await issueInvite(employeeA);
    const joined = await join(code);
    const { callback, sessionCookie } = await completeSignIn(joined);
    expect(callback.status).toBe(302);
    expect(sessionCookie).toBeTruthy();

    const me = await call('/v1/auth/me', { cookie: sessionCookie! });
    expect(me.status).toBe(200);
    expect(me.json.tenantId).toBe(tenantA);
    expect(me.json.userId).toBe(NEWCOMER);

    // And the self surface answers for that account: it is an employee now.
    const profile = await call('/v1/self/profile', {
      tenantId: tenantA,
      userId: NEWCOMER,
    });
    expect(profile.status).toBe(200);
    expect(profile.json.id).toBe(employeeA);
  });

  it('an invite is SINGLE USE', async () => {
    const code = await issueInvite(employeeA);
    const first = await join(code);
    expect(first.status).toBe(201);
    const firstCallback = await completeSignIn(first);
    expect(firstCallback.callback.status).toBe(302);
    expect(String(firstCallback.callback.headers.get('location'))).not.toContain('error=');

    // A second account tries the same code.
    identity = { sub: testUserId(tenantA, 6), email: 'a@it.test' };
    const second = await join(code);
    // The join itself is refused: the code is no longer outstanding.
    expect(second.status).toBe(400);
    expect(second.json.message).toMatch(/not valid/i);

    // And no second binding was created.
    const membership = await rows(
      `SELECT count(*)::int AS n FROM memberships WHERE tenant_id = $1 AND user_id = $2`,
      [tenantA, identity.sub],
    );
    expect(membership[0].n).toBe(0);
  });

  it('an invite EXPIRES', async () => {
    // An invite that was already past its expiry when it was written. The
    // database refuses an expiry that is not in the future, so the row is
    // backdated rather than made impossible.
    const code = 'ABCD-EFGH-JKLM-NPQR-STUV-WXYZ';
    const codeHash = hashInviteCode(normalizeInviteCode(code)!);
    await owner.query(
      `INSERT INTO employee_invites
         (tenant_id, employee_id, code_hash, status, issued_by, expires_at, created_at)
       VALUES ($1,$2,$3,'PENDING',$4, now() - interval '1 hour', now() - interval '2 hours')`,
      [tenantA, employeeA, codeHash, ADMIN_A],
    );

    const joined = await join(code);
    expect(joined.status).toBe(400);
    expect(joined.json.message).toMatch(/not valid/i);

    // The attempt is on the record, in the tenant's own chain.
    const audited = await rows(
      `SELECT after FROM audit_log WHERE tenant_id = $1 AND action = 'employee_invite.redeem.attempted'`,
      [tenantA],
    );
    expect(audited.length).toBeGreaterThan(0);
    expect(JSON.stringify(audited)).toMatch(/EXPIRED/);
  });

  it('refuses a redeemer who is already bound to another employee', async () => {
    const code = await issueInvite(employeeA);
    // The account that redeems is somebody else's employee already.
    identity = { sub: OTHER_EMPLOYEE_USER, email: 'a@it.test' };
    const joined = await join(code);
    expect(joined.status).toBe(201);

    const { callback } = await completeSignIn(joined);
    // The browser is sent back with the reason, and no binding is changed.
    expect(callback.status).toBe(302);
    expect(String(callback.headers.get('location'))).toMatch(/error=invite_not_yours/);

    const membership = await rows(
      `SELECT employee_id FROM memberships WHERE tenant_id = $1 AND user_id = $2`,
      [tenantA, OTHER_EMPLOYEE_USER],
    );
    expect(membership[0].employee_id).toBe(employeeB);

    // The refusal is on the record.
    const audited = await rows(
      `SELECT action, after FROM audit_log
        WHERE tenant_id = $1 AND action = 'ACCESS_DENIED:employee_invite.redeemed'`,
      [tenantA],
    );
    expect(audited.length).toBeGreaterThan(0);
    expect(JSON.stringify(audited)).toMatch(/ALREADY_BOUND_ELSEWHERE/);
  });

  it('refuses a code presented for a different email address', async () => {
    const code = await issueInvite(employeeA);
    identity = { sub: NEWCOMER, email: 'somebody-else@it.test' };
    const joined = await join(code);
    expect(joined.status).toBe(201);

    const { callback } = await completeSignIn(joined);
    expect(String(callback.headers.get('location'))).toMatch(/error=invite_not_yours/);

    // No account was created for that email address.
    const created = await rows(`SELECT count(*)::int AS n FROM users WHERE tenant_id = $1 AND email = $2`, [
      tenantA,
      'somebody-else@it.test',
    ]);
    expect(created[0].n).toBe(0);
  });

  it('an invite of one tenant cannot be redeemed in another', async () => {
    const code = await issueInvite(employeeA);
    // The account belongs to tenant B.
    identity = { sub: NEWCOMER_B, email: 'a@it.test' };
    const joined = await join(code);
    expect(joined.status).toBe(201);
    const { callback } = await completeSignIn(joined);
    expect(String(callback.headers.get('location'))).toMatch(/error=invite_not_yours/);

    // Nothing was written into tenant B.
    const inB = await rows(`SELECT count(*)::int AS n FROM memberships WHERE tenant_id = $1 AND user_id = $2`, [
      tenantB,
      NEWCOMER_B,
    ]);
    expect(inB[0].n).toBe(0);
    // And nothing was written into tenant A either.
    const inA = await rows(`SELECT count(*)::int AS n FROM memberships WHERE tenant_id = $1 AND user_id = $2`, [
      tenantA,
      NEWCOMER_B,
    ]);
    expect(inA[0].n).toBe(0);
  });

  it('an unexpired, unredeemed invite cannot be guessed: the attempts are counted and audited', async () => {
    const code = await issueInvite(employeeFresh);
    // An account that has never been bound to anything.
    const guesser = testUserId(tenantA, 7);
    identity = { sub: guesser, email: 'fresh@it.test' };
    const statuses: number[] = [];
    let limited = false;
    for (let i = 0; i < 40; i += 1) {
      const r = await join(code);
      statuses.push(r.status);
      if (r.status === 429) {
        limited = true;
        break;
      }
    }
    expect(limited).toBe(true);
    expect(statuses.filter((s) => s === 201).length).toBeGreaterThan(0);

    // Every attempt against a KNOWN invite is on the record.
    const audited = await rows(
      `SELECT count(*)::int AS n FROM audit_log
        WHERE tenant_id = $1 AND action = 'employee_invite.redeem.attempted'`,
      [tenantA],
    );
    expect(audited[0].n).toBeGreaterThanOrEqual(statuses.length);

    // And none of those attempts bound anybody to anything.
    const membership = await rows(
      `SELECT count(*)::int AS n FROM memberships WHERE tenant_id = $1 AND user_id = $2`,
      [tenantA, guesser],
    );
    expect(membership[0].n).toBe(0);
  });

  it('an account with no employee gets a clear message, never a 500', async () => {
    // The self surface, for a session that resolves to no employee.
    const profile = await call('/v1/self/profile', { tenantId: tenantA, userId: NOBODY });
    expect(profile.status).toBe(403);
    expect(profile.json.message).toMatch(/not bound to an employee/i);
    expect(profile.status).not.toBe(500);

    // The guidance for somebody who has no account at all.
    const guidance = await call('/v1/auth/self-signup');
    expect(guidance.status).toBe(200);
    expect(guidance.json.method).toBe('INVITE_CODE');
    expect(JSON.stringify(guidance.json.instructions)).toMatch(/invite code/i);

    // A join with no code, and a join with a code that cannot be one: both
    // are refusals, and neither is a 500.
    const empty = await join('');
    expect(empty.status).toBe(400);
    expect(empty.status).not.toBe(500);
    const nonsense = await join('not-a-code');
    expect(nonsense.status).toBe(400);
    expect(nonsense.json.message).toMatch(/not valid/i);
    expect(nonsense.status).not.toBe(500);
  });

  it('refuses to mint an invite for an employee with no email address on file', async () => {
    const r = await call(`/v1/employees/${employeeNoEmail}/invites`, {
      method: 'POST',
      tenantId: tenantA,
      userId: ADMIN_A,
      roles: ['hr.view', 'hr.write'],
      body: {},
    });
    expect(r.status).toBe(400);
    expect(r.json.message).toMatch(/email address/i);
    // And nothing was written.
    const invites = await rows(
      `SELECT count(*)::int AS n FROM employee_invites WHERE tenant_id = $1 AND employee_id = $2`,
      [tenantA, employeeNoEmail],
    );
    expect(invites[0].n).toBe(0);
  });

  it('an invite can never name another tenant\'s employee', async () => {
    // The composite foreign key is the boundary: it is not the service that
    // refuses, it is the database.
    let refused = false;
    try {
      await owner.query(
        `INSERT INTO employee_invites
           (tenant_id, employee_id, code_hash, status, issued_by, expires_at)
         VALUES ($1, $2, 'verify-cross-tenant-invite', 'PENDING', $3, now() + interval '1 day')`,
        [tenantA, employeeOtherTenant, ADMIN_A],
      );
    } catch (error) {
      refused = true;
      expect(String((error as { message?: string }).message ?? '')).toMatch(
        /foreign key|violates/i,
      );
    }
    expect(refused).toBe(true);
  });

  it('the administrator sees the account state, the verification state and the override state', async () => {
    // An employee with no account yet: the administrator's view says so.
    const code = await issueInvite(employeeFresh);
    const account = await call(`/v1/employees/${employeeFresh}/account`, {
      tenantId: tenantA,
      userId: ADMIN_A,
      roles: ['hr.view'],
    });
    expect(account.status).toBe(200);
    expect(account.json.boundUserId).toBeNull();
    expect(account.json.outstanding).toBeGreaterThan(0);
    // The code is NEVER in the administrator's view of the invite.
    expect(JSON.stringify(account.json)).not.toContain(code);

    // The override: an administrator asks for it, and a SECOND administrator
    // approves it (master prompt B5: an override is a maker-checker decision).
    const override = await call(`/v1/employees/${employeeA}/onboarding/overrides`, {
      method: 'POST',
      tenantId: tenantA,
      userId: ADMIN_A,
      roles: ['hr.view', 'hr.write', 'payroll.run'],
      body: { reason: 'the marksheet is with the notary, on the way' },
    });
    expect(override.status).toBe(201);
    expect(override.json.status).toBe('PENDING');

    // The requester cannot approve their own request.
    const selfApproved = await call(
      `/v1/employees/${employeeA}/onboarding/overrides/${override.json.id}/approve`,
      {
        method: 'POST',
        tenantId: tenantA,
        userId: ADMIN_A,
        roles: ['hr.view', 'hr.write', 'payroll.run'],
        body: {},
      },
    );
    expect(selfApproved.status).toBe(403);

    // A second person can.
    const approved = await call(
      `/v1/employees/${employeeA}/onboarding/overrides/${override.json.id}/approve`,
      {
        method: 'POST',
        tenantId: tenantA,
        userId: CHECKER_A,
        roles: ['hr.view', 'hr.write', 'payroll.run'],
        body: {},
      },
    );
    expect(approved.status).toBe(201);

    const checklist = await call(`/v1/employees/${employeeA}/onboarding`, {
      tenantId: tenantA,
      userId: ADMIN_A,
      roles: ['hr.view'],
    });
    expect(checklist.status).toBe(200);
    const gates = checklist.json.gates;

    // Gate 2 - verification: nothing is verified, and no provider exists.
    expect(gates.verification.state).toBe('NOT_VERIFIED');
    expect(gates.verification.available).toBe(false);
    // Gate 3 - processing: allowed by the override, and the identity is NOT
    // verified. The override opens the third gate and only the third gate.
    expect(gates.processing.allowed).toBe(true);
    expect(gates.processing.basis).toBe('OVERRIDE');
    expect(gates.processing.identityVerified).toBe(false);
    expect(gates.processing.override.id).toBeTruthy();
    expect(gates.processing.reason).toMatch(/NOT verified/i);
  });

  it('the employee sees the same three gates, and the override', async () => {
    const asked = await call(`/v1/employees/${employeeA}/onboarding/overrides`, {
      method: 'POST',
      tenantId: tenantA,
      userId: ADMIN_A,
      roles: ['hr.view', 'hr.write', 'payroll.run'],
      body: { reason: 'the marksheet is with the notary, on the way' },
    });
    expect(asked.status).toBe(201);
    await call(`/v1/employees/${employeeA}/onboarding/overrides/${asked.json.id}/approve`, {
      method: 'POST',
      tenantId: tenantA,
      userId: CHECKER_A,
      roles: ['hr.view', 'hr.write', 'payroll.run'],
      body: {},
    });

    const self = await call('/v1/self/documents', { tenantId: tenantA, userId: EMPLOYEE_USER });
    expect(self.status).toBe(200);
    const gates = self.json.gates;

    // The three answers are three answers.
    expect(gates.presence.requiredCount).toBe(1);
    expect(gates.presence.complete).toBe(false);
    expect(gates.presence.missing).toEqual(['MARKSHEET_10']);
    expect(gates.verification.state).toBe('NOT_VERIFIED');
    expect(gates.processing.basis).toBe('OVERRIDE');
    expect(gates.processing.identityVerified).toBe(false);
    // The employee is told about the override, because it concerns them.
    expect(self.json.override).toBeTruthy();
    expect(self.json.override.reason).toMatch(/notary/i);
  });

  it('the three gates are never collapsed into one word', async () => {
    const self = await call('/v1/self/documents', { tenantId: tenantA, userId: EMPLOYEE_USER });
    expect(self.status).toBe(200);
    const gates = self.json.gates;

    // Three separate answers...
    expect(Object.keys(gates).sort()).toEqual(['presence', 'processing', 'verification']);
    // ...three different labels...
    const labels = [gates.presence.label, gates.verification.label, gates.processing.label];
    expect(new Set(labels).size).toBe(3);
    // ...and the presence answer never claims a verification.
    expect(gates.presence.label).not.toMatch(/verif/i);
    expect(gates.verification.label).toMatch(/identity verification/i);
    expect(gates.processing.label).toMatch(/payroll processing/i);
    // The identity answer says the truth: nothing is verified.
    expect(gates.verification.state).toBe('NOT_VERIFIED');
    expect(gates.verification.available).toBe(false);
  });
});
