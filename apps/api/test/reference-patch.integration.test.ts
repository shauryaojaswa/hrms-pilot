/**
 * THE SETUP SCREENS' EDIT BUTTONS.
 *
 * Every setup screen offered Edit and sent PATCH /v1/<resource>/:id - and the
 * API had no PATCH route for any of them. Not one reference record could be
 * changed after it was created; each Edit was a 404 dressed up as a toast.
 *
 * This proves the four remaining reference resources (legal entities have
 * their own file, because the TAN lives there):
 *
 *   - work locations, departments, designations, shifts can be edited;
 *   - each edit carries the same validation as the create;
 *   - a department cannot become its own ancestor;
 *   - editing needs hr.write, and one tenant cannot edit another's row.
 *
 * Requires: docker compose -f db/docker-compose.yml up -d
 *           npm run db:migrate
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { NestFactory } from '@nestjs/core';
import type { INestApplication } from '@nestjs/common';
import pg from 'pg';
import { AppModule } from '../src/app.module.js';
import { testUserId } from './test-ids.js';

const OWNER_URL =
  process.env.DATABASE_URL ?? 'postgres://postgres:hrms_dev_only@localhost:55432/hrms';

const owner = new pg.Client({ connectionString: OWNER_URL });

let app: INestApplication;
let baseUrl: string;
let tenantA: string;
let tenantB: string;
let USER_WRITER: string;
let USER_VIEWER: string;
let entityA: string;

async function call(
  path: string,
  opts: {
    method?: string;
    tenantId?: string;
    userId?: string;
    roles?: string[];
    body?: unknown;
  } = {},
): Promise<{ status: number; json: any }> {
  const headers: Record<string, string> = { 'content-type': 'application/json' };
  headers['x-tenant-id'] = opts.tenantId ?? tenantA;
  headers['x-user-id'] = opts.userId ?? USER_WRITER;
  headers['x-roles'] = (opts.roles ?? ['hr.write']).join(',');
  const response = await fetch(`${baseUrl}${path}`, {
    method: opts.method ?? 'GET',
    headers,
    body: opts.body === undefined ? undefined : JSON.stringify(opts.body),
  });
  const text = await response.text();
  return { status: response.status, json: text ? JSON.parse(text) : null };
}

beforeAll(async () => {
  await owner.connect();
  tenantA = (await owner.query(`SELECT provision_tenant('it_ref_patch_a') AS id`)).rows[0].id;
  tenantB = (await owner.query(`SELECT provision_tenant('it_ref_patch_b') AS id`)).rows[0].id;
  USER_WRITER = testUserId(tenantA, 1);
  USER_VIEWER = testUserId(tenantA, 2);

  await owner.query(`INSERT INTO users (tenant_id, id, full_name, email) VALUES ($1,$2,'Writer','w@test.com')`, [tenantA, USER_WRITER]);
  await owner.query(`INSERT INTO memberships (tenant_id, user_id, roles) VALUES ($1,$2,$3)`, [tenantA, USER_WRITER, ['hr.write', 'hr.view']]);
  await owner.query(`INSERT INTO users (tenant_id, id, full_name, email) VALUES ($1,$2,'Viewer','v@test.com')`, [tenantA, USER_VIEWER]);
  await owner.query(`INSERT INTO memberships (tenant_id, user_id, roles) VALUES ($1,$2,$3)`, [tenantA, USER_VIEWER, ['hr.view']]);

  entityA = (await owner.query(`INSERT INTO legal_entities (tenant_id, name) VALUES ($1,'Ref A Ltd') RETURNING id`, [tenantA])).rows[0].id;

  app = await NestFactory.create(AppModule, { logger: ['error'] });
  await app.listen(0);
  const address = app.getHttpServer().address();
  baseUrl = `http://127.0.0.1:${address.port}`;
}, 60_000);

afterAll(async () => {
  await app?.close();
  await owner.query('SELECT purge_tenant($1)', [tenantA]).catch(() => undefined);
  await owner.query('SELECT purge_tenant($1)', [tenantB]).catch(() => undefined);
  await owner.end();
}, 60_000);

describe('editing a work location', () => {
  it('updates the name, state and local body', async () => {
    const created = await call('/v1/work-locations', {
      method: 'POST',
      body: { entityId: entityA, name: 'Mumbai Office', stateCode: 'MH' },
    });
    expect(created.status).toBe(201);

    const patched = await call(`/v1/work-locations/${created.json.id}`, {
      method: 'PATCH',
      body: { entityId: entityA, name: 'Pune Office', stateCode: 'KA', localBody: 'BBMP' },
    });
    expect(patched.status).toBe(200);
    expect(patched.json.name).toBe('Pune Office');
    expect(patched.json.stateCode).toBe('KA');
    expect(patched.json.localBody).toBe('BBMP');

    const list = await call('/v1/work-locations', { roles: ['hr.view'] });
    expect(list.json.items.find((x: any) => x.id === created.json.id).name).toBe('Pune Office');
  });

  it('refuses a bad state code and a bad entity id', async () => {
    const created = await call('/v1/work-locations', {
      method: 'POST',
      body: { entityId: entityA, name: 'Keep Me', stateCode: 'MH' },
    });
    const badState = await call(`/v1/work-locations/${created.json.id}`, {
      method: 'PATCH',
      body: { entityId: entityA, name: 'Keep Me', stateCode: 'Maharashtra' },
    });
    expect(badState.status).toBe(400);
    const badEntity = await call(`/v1/work-locations/${created.json.id}`, {
      method: 'PATCH',
      body: { entityId: 'nope', name: 'Keep Me', stateCode: 'MH' },
    });
    expect(badEntity.status).toBe(400);
    const row = await owner.query(`SELECT name, state_code FROM work_locations WHERE tenant_id = $1 AND id = $2`, [tenantA, created.json.id]);
    expect(row.rows[0]).toEqual({ name: 'Keep Me', state_code: 'MH' });
  });
});

describe('editing a department', () => {
  it('renames it and moves it under a parent, then back to top level', async () => {
    const root = await call('/v1/departments', { method: 'POST', body: { name: 'Operations' } });
    const child = await call('/v1/departments', { method: 'POST', body: { name: 'Dispatch' } });
    expect(root.status).toBe(201);
    expect(child.status).toBe(201);

    const moved = await call(`/v1/departments/${child.json.id}`, {
      method: 'PATCH',
      body: { name: 'Dispatch Team', parentId: root.json.id },
    });
    expect(moved.status).toBe(200);
    expect(moved.json.name).toBe('Dispatch Team');
    expect(moved.json.parentId).toBe(root.json.id);

    const topLevel = await call(`/v1/departments/${child.json.id}`, {
      method: 'PATCH',
      body: { name: 'Dispatch Team', parentId: null },
    });
    expect(topLevel.status).toBe(200);
    expect(topLevel.json.parentId).toBeUndefined();
  });

  it('refuses to make a department its own parent or its own ancestor', async () => {
    const root = await call('/v1/departments', { method: 'POST', body: { name: 'Root' } });
    const child = await call('/v1/departments', { method: 'POST', body: { name: 'Child', parentId: root.json.id } });

    const self = await call(`/v1/departments/${root.json.id}`, {
      method: 'PATCH',
      body: { name: 'Root', parentId: root.json.id },
    });
    expect(self.status).toBe(400);

    // Root under its own child would be a cycle two levels deep.
    const cycle = await call(`/v1/departments/${root.json.id}`, {
      method: 'PATCH',
      body: { name: 'Root', parentId: child.json.id },
    });
    expect(cycle.status).toBe(400);
    const row = await owner.query(`SELECT parent_id FROM departments WHERE tenant_id = $1 AND id = $2`, [tenantA, root.json.id]);
    expect(row.rows[0].parent_id).toBeNull();
  });

  it('needs hr.write and refuses another tenant\'s department', async () => {
    const deptA = await call('/v1/departments', { method: 'POST', body: { name: 'Secret' } });
    const deptB = (await owner.query(`INSERT INTO departments (tenant_id, name) VALUES ($1,'B Dept') RETURNING id`, [tenantB])).rows[0].id;

    const viewer = await call(`/v1/departments/${deptA.json.id}`, {
      method: 'PATCH',
      userId: USER_VIEWER,
      roles: ['hr.view'],
      body: { name: 'Viewer Edit' },
    });
    expect(viewer.status).toBe(403);

    const cross = await call(`/v1/departments/${deptB}`, {
      method: 'PATCH',
      body: { name: 'Hijacked' },
    });
    expect(cross.status).toBe(404);
    const row = await owner.query(`SELECT name FROM departments WHERE tenant_id = $1 AND id = $2`, [tenantB, deptB]);
    expect(row.rows[0].name).toBe('B Dept');
  });
});

describe('editing a designation', () => {
  it('updates the name and the statutory flags', async () => {
    const created = await call('/v1/designations', {
      method: 'POST',
      body: { name: 'Analyst', isSupervisory: false, isManagerial: false },
    });
    expect(created.status).toBe(201);
    const patched = await call(`/v1/designations/${created.json.id}`, {
      method: 'PATCH',
      body: { name: 'Senior Analyst', isSupervisory: true, isManagerial: true },
    });
    expect(patched.status).toBe(200);
    expect(patched.json.name).toBe('Senior Analyst');
    expect(patched.json.isSupervisory).toBe(true);
    expect(patched.json.isManagerial).toBe(true);
  });

  it('refuses a blank name', async () => {
    const created = await call('/v1/designations', { method: 'POST', body: { name: 'Clerk' } });
    const blank = await call(`/v1/designations/${created.json.id}`, {
      method: 'PATCH',
      body: { name: '   ', isSupervisory: false, isManagerial: false },
    });
    expect(blank.status).toBe(400);
  });
});

describe('editing a shift', () => {
  it('updates the times, minutes and weekly offs', async () => {
    const created = await call('/v1/shifts', {
      method: 'POST',
      body: {
        name: 'Day', startTime: '09:00', endTime: '18:00', crossesMidnight: false,
        breakMinutes: 60, graceMinutes: 10, halfDayMinutes: 240, fullDayMinutes: 480,
        otAfterMinutes: 480, otEnabled: false, weeklyOffs: [0],
      },
    });
    expect(created.status).toBe(201);
    const patched = await call(`/v1/shifts/${created.json.id}`, {
      method: 'PATCH',
      body: {
        locationId: null, name: 'Night', startTime: '22:00', endTime: '06:00', crossesMidnight: true,
        breakMinutes: 30, graceMinutes: 5, halfDayMinutes: 240, fullDayMinutes: 480,
        otAfterMinutes: 480, otEnabled: true, weeklyOffs: [0, 6],
      },
    });
    expect(patched.status).toBe(200);
    expect(patched.json.name).toBe('Night');
    // Postgres `time` comes back as HH:MM:SS, the same shape create and list
    // return; the setup screen slices it to HH:MM for the form.
    expect(patched.json.startTime).toBe('22:00:00');
    expect(patched.json.crossesMidnight).toBe(true);
    expect(patched.json.weeklyOffs).toEqual([0, 6]);
    expect(patched.json.otEnabled).toBe(true);
  });

  it('refuses a bad time, a missing full day and a non-uuid location', async () => {
    const created = await call('/v1/shifts', {
      method: 'POST',
      body: {
        name: 'Day', startTime: '09:00', endTime: '18:00', crossesMidnight: false,
        breakMinutes: 60, graceMinutes: 10, halfDayMinutes: 240, fullDayMinutes: 480,
        otAfterMinutes: 480, otEnabled: false, weeklyOffs: [0],
      },
    });
    const badTime = await call(`/v1/shifts/${created.json.id}`, {
      method: 'PATCH',
      body: {
        name: 'Day', startTime: '25:99', endTime: '18:00', crossesMidnight: false,
        breakMinutes: 60, graceMinutes: 10, halfDayMinutes: 240, fullDayMinutes: 480,
        otAfterMinutes: 480, otEnabled: false, weeklyOffs: [0],
      },
    });
    expect(badTime.status).toBe(400);
    const noFullDay = await call(`/v1/shifts/${created.json.id}`, {
      method: 'PATCH',
      body: { name: 'Day', startTime: '09:00', endTime: '18:00', crossesMidnight: false, halfDayMinutes: 240 },
    });
    expect(noFullDay.status).toBe(400);
    const badLocation = await call(`/v1/shifts/${created.json.id}`, {
      method: 'PATCH',
      body: {
        locationId: 'nope', name: 'Day', startTime: '09:00', endTime: '18:00', crossesMidnight: false,
        breakMinutes: 60, graceMinutes: 10, halfDayMinutes: 240, fullDayMinutes: 480,
        otAfterMinutes: 480, otEnabled: false, weeklyOffs: [0],
      },
    });
    expect(badLocation.status).toBe(400);
  });
});
