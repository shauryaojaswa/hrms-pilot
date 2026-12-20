/**
 * ADVERSARIAL suite harness.
 *
 * A deliberately small, self-contained bootstrap for the adversarial tests in
 * this directory. It exists so that every adversarial file can stand on its
 * own (its own tenant, its own users, its own legal entities) and so that no
 * adversarial file can interfere with another agent's suite.
 *
 * NOT a test file: the name does not end in `.test.ts`, so vitest never
 * collects it.
 */
import { NestFactory } from '@nestjs/core';
import type { INestApplication } from '@nestjs/common';
import pg from 'pg';
import { AppModule } from '../../src/app.module.js';
import { testUserId } from '../test-ids.js';

export const OWNER_URL =
  process.env.DATABASE_URL ?? 'postgres://postgres:hrms_dev_only@localhost:55432/hrms';

export const owner = new pg.Client({ connectionString: OWNER_URL });

export interface SeedOptions {
  /** Tenant name — MUST start with `it_` so purge_tenant() will accept it. */
  tenantName: string;
  /** Employee codes to create. */
  employees?: string[];
  /** Period to seed attendance for (YYYY-MM). */
  month?: string;
  /** Extra months to seed attendance for (YYYY-MM) — one run per period. */
  extraMonths?: string[];
  /** Number of days in the period. */
  days?: number;
  /** State code of the work location. */
  state?: string;
  /** Basic monthly amount in paise. */
  basicPaise?: string;
  /** Special allowance monthly amount in paise. */
  specialPaise?: string;
  /** Create a second legal entity (for the entity-scope tests). */
  secondEntity?: boolean;
}

export interface Seeded {
  tenantId: string;
  user1: string;
  user2: string;
  entityId: string;
  entityId2: string | null;
  locationId: string;
  employeeIds: string[];
  employeeCodes: string[];
  period: { periodStart: string; periodEnd: string; financialYear: string };
}

export interface Harness {
  app: INestApplication;
  baseUrl: string;
  seeded: Seeded;
  /** HTTP helper with the tenancy headers. */
  call: (
    path: string,
    options?: {
      method?: string;
      tenantId?: string;
      userId?: string;
      roles?: string[];
      headers?: Record<string, string>;
      body?: unknown;
    },
  ) => Promise<{ status: number; json: any; text: string }>;
  cleanup: () => Promise<void>;
}

/** The payroll period the seeded attendance covers. */
export function periodFor(month: string, days: number) {
  const year = Number(month.slice(0, 4));
  const lastDay = new Date(Date.UTC(year, Number(month.slice(5, 7)), 0)).getUTCDate();
  const end = Math.min(days, lastDay);
  return {
    periodStart: `${month}-01`,
    periodEnd: `${month}-${String(end).padStart(2, '0')}`,
    financialYear: '2026-27',
  };
}

/** How many days the given YYYY-MM month has. */
export function daysInMonth(month: string): number {
  const year = Number(month.slice(0, 4));
  return new Date(Date.UTC(year, Number(month.slice(5, 7)), 0)).getUTCDate();
}

/**
 * Provision a tenant, seed it, and start the API.
 *
 * The employee salary shape is deliberately simple (BASIC + SPECIAL_ALLOWANCE,
 * both prorated) so that the money in a run is easy to reason about.
 */
export async function bootstrap(options: SeedOptions): Promise<Harness> {
  await owner.connect();

  const tenantId = (await owner.query(`SELECT provision_tenant($1) AS id`, [options.tenantName]))
    .rows[0].id;
  const user1 = testUserId(tenantId, 1);
  const user2 = testUserId(tenantId, 2);

  const entityId = (
    await owner.query(`INSERT INTO legal_entities (tenant_id, name) VALUES ($1, $2) RETURNING id`, [
      tenantId,
      `${options.tenantName} Primary`,
    ])
  ).rows[0].id;

  let entityId2: string | null = null;
  if (options.secondEntity) {
    entityId2 = (
      await owner.query(`INSERT INTO legal_entities (tenant_id, name) VALUES ($1, $2) RETURNING id`, [
        tenantId,
        `${options.tenantName} Second`,
      ])
    ).rows[0].id;
  }

  const locationId = (
    await owner.query(
      `INSERT INTO work_locations (tenant_id, entity_id, name, state_code)
       VALUES ($1, $2, $3, $4) RETURNING id`,
      [tenantId, entityId, `${options.tenantName} Location`, options.state ?? 'MH'],
    )
  ).rows[0].id;

  const structureId = (
    await owner.query(
      `INSERT INTO salary_structures (tenant_id, name, status) VALUES ($1, $2, 'PUBLISHED') RETURNING id`,
      [tenantId, `${options.tenantName} Structure`],
    )
  ).rows[0].id;

  const basicPaise = options.basicPaise ?? '12000000';
  const specialPaise = options.specialPaise ?? '12000000';
  const components = {
    components: [
      {
        code: 'BASIC',
        name: 'Basic',
        kind: 'EARNING',
        source: 'FIXED',
        rounding: 'PAISE_HALF_UP',
        prorate: true,
        balancing: false,
        character: 'BASIC',
        exemptUnder: 'NONE',
      },
      {
        code: 'SPECIAL_ALLOWANCE',
        name: 'Special Allowance',
        kind: 'EARNING',
        source: 'FIXED',
        rounding: 'PAISE_HALF_UP',
        prorate: true,
        balancing: false,
        character: 'SPECIAL_ALLOWANCE',
        exemptUnder: 'NONE',
      },
    ],
    monthly: { BASIC: basicPaise, SPECIAL_ALLOWANCE: specialPaise },
  };

  const employeeCodes = options.employees ?? ['ADV-E1'];
  const employeeIds: string[] = [];
  const month = options.month ?? '2026-11';
  const days = options.days ?? 30;
  const period = periodFor(month, days);

  for (const code of employeeCodes) {
    const employeeId = (
      await owner.query(
        `INSERT INTO employees
           (tenant_id, employee_code, full_name, date_of_birth, gender, date_of_joining,
            location_id, status, statutory_flags)
         VALUES ($1, $2, $3, '1990-01-01', 'MALE', '2020-01-01', $4, 'ACTIVE',
                 '{"pf": true, "pfEps": true, "esi": false, "bonusDaysWorkedInYear": 240}'::jsonb)
         RETURNING id`,
        [tenantId, code, `Adversarial ${code}`, locationId],
      )
    ).rows[0].id;
    employeeIds.push(employeeId);

    await owner.query(
      `INSERT INTO employee_salary_versions
         (tenant_id, employee_id, structure_id, ctc_paisa, components, valid_from)
       VALUES ($1, $2, $3, $4, $5::jsonb, '2020-01-01')`,
      [
        tenantId,
        employeeId,
        structureId,
        String(Number(basicPaise) + Number(specialPaise)),
        JSON.stringify(components),
      ],
    );

    for (const seedMonth of [month, ...(options.extraMonths ?? [])]) {
      const seedDays = Math.min(days, daysInMonth(seedMonth));
      for (let day = 1; day <= seedDays; day++) {
        await owner.query(
          `INSERT INTO attendance_days
             (tenant_id, employee_id, day_date, status, worked_minutes, ot_minutes, computed_version)
           VALUES ($1, $2, $3, 'PRESENT', 480, 0, 'adversarial')`,
          [tenantId, employeeId, `${seedMonth}-${String(day).padStart(2, '0')}`],
        );
      }
    }
  }

  const app = await NestFactory.create(AppModule, { logger: ['error'] });
  await app.listen(0);
  const address = app.getHttpServer().address() as { port: number };
  const baseUrl = `http://127.0.0.1:${address.port}`;

  const call = async (
    path: string,
    callOptions: {
      method?: string;
      tenantId?: string;
      userId?: string;
      roles?: string[];
      headers?: Record<string, string>;
      body?: unknown;
    } = {},
  ): Promise<{ status: number; json: any; text: string }> => {
    const headers: Record<string, string> = { 'content-type': 'application/json' };
    headers['x-tenant-id'] = callOptions.tenantId ?? tenantId;
    if (callOptions.userId) headers['x-user-id'] = callOptions.userId;
    if (callOptions.roles) headers['x-roles'] = callOptions.roles.join(',');
    for (const [k, v] of Object.entries(callOptions.headers ?? {})) headers[k] = v;
    const response = await fetch(`${baseUrl}${path}`, {
      method: callOptions.method ?? 'GET',
      headers,
      body: callOptions.body === undefined ? undefined : JSON.stringify(callOptions.body),
    });
    const text = await response.text();
    let json: any = null;
    try {
      json = text.length > 0 ? JSON.parse(text) : null;
    } catch {
      json = null;
    }
    return { status: response.status, json, text };
  };

  const cleanup = async () => {
    await app?.close();
    try {
      await owner.query('SELECT purge_tenant($1)', [tenantId]);
    } catch (error) {
      // Leave nothing behind: if the sanctioned purge refuses, say so loudly
      // rather than leaving a tenant in the database forever.
      console.error(`[adversarial] purge_tenant(${tenantId}) failed:`, (error as Error).message);
      throw error;
    }
  };

  return {
    app,
    baseUrl,
    seeded: { tenantId, user1, user2, entityId, entityId2, locationId, employeeIds, employeeCodes, period },
    call,
    cleanup,
  };
}

/** Close the shared owner client. Call once, after every file is done. */
export async function closeOwner(): Promise<void> {
  await owner.end().catch(() => undefined);
}
