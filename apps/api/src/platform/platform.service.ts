/**
 * Platform administration: create a company, list the companies an operator
 * may enter.
 *
 * A company IS a tenant. Creating one provisions the tenant, binds the
 * operator to it as an ordinary tenant user (through the door in
 * `OperatorService`, never by writing `users.operator_id` here), applies the
 * starter kit through the SAME onboarding service the tenant's own
 * administrator uses, and records the payroll cycle the owner chose.
 *
 * Nothing here is hard-coded to a number of companies: a fourth, fifth or
 * hundredth company is the same call with a different name.
 */
import {
  BadRequestException,
  ConflictException,
  HttpException,
  HttpStatus,
  Inject,
  Injectable,
  ServiceUnavailableException,
  UnauthorizedException,
} from '@nestjs/common';
import type pg from 'pg';
import { DatabaseService } from '../db/database.service.js';
import { OperatorService, type OperatorTenant } from '../operator/operator.service.js';
import { OnboardingService } from '../onboarding/onboarding.service.js';
import { DocumentsService } from '../documents/documents.service.js';
import { AdminService } from '../admin/admin.service.js';
import { AuthService, UnauthorizedError } from '../auth/auth.service.js';
import { verifyCognitoPassword } from '../auth/cognito-password-verify.js';
import { seedSystemFieldDefinitions } from '../employee-fields/employee-fields.service.js';
import { writeAuditLog } from '../audit/audit-log.js';
import type { TenantContext } from '../tenancy/tenant-context.js';
import { isDateString } from '../common/validation.js';

/**
 * The eight roles this product knows. A company administrator is created with
 * all of them: the operator IS the administrator of the company it creates.
 * A request body may not narrow or widen this - roles are granted through
 * the tenant's own admin surface, never through a platform call.
 */
export const ALL_ROLES = [
  'hr.view',
  'hr.write',
  'payroll.view',
  'payroll.run',
  'payroll.approve',
  'payroll.rules.publish',
  'payroll.export',
  'payroll.bank',
] as const;

/** The document checklist every new company starts with (owner decision 9). */
const STARTER_DOCUMENTS: ReadonlyArray<{ type: string; required: boolean }> = [
  { type: 'AADHAAR', required: true },
  { type: 'PAN', required: true },
  { type: 'BANK_PROOF', required: true },
  { type: 'PASSPORT_PHOTO', required: true },
  { type: 'ADDRESS_PROOF', required: false },
  { type: 'MARKSHEET_10', required: false },
  { type: 'MARKSHEET_12', required: false },
  { type: 'QUALIFICATION_OTHER', required: false },
  { type: 'EXPERIENCE_LETTER', required: false },
];

/**
 * The salary components the owner's own salary structure names. They are
 * seeded into the tenant's structure so a company starts with the vocabulary
 * its HR already uses; the per-company catalogue that makes them editable is
 * a later slice.
 */
const STARTER_COMPONENTS: ReadonlyArray<{ code: string; label: string; kind: 'EARNING' | 'DEDUCTION' | 'EMPLOYER' }> = [
  { code: 'BASIC', label: 'Basic + DA', kind: 'EARNING' },
  { code: 'STIPEND', label: 'Stipend', kind: 'EARNING' },
  { code: 'HRA', label: 'HRA', kind: 'EARNING' },
  { code: 'MOBILE', label: 'Mobile', kind: 'EARNING' },
  { code: 'TA', label: 'TA', kind: 'EARNING' },
  { code: 'OTHER', label: 'Other', kind: 'EARNING' },
  { code: 'WASHING', label: 'Washing Allowance', kind: 'EARNING' },
  { code: 'STATUTORY_BONUS', label: 'Statutory Bonus', kind: 'EARNING' },
  { code: 'EMP_PF', label: 'Employee PF', kind: 'DEDUCTION' },
  { code: 'EMP_ESIC', label: 'Employee ESIC', kind: 'DEDUCTION' },
  { code: 'PT', label: 'Professional tax', kind: 'DEDUCTION' },
  { code: 'LWF', label: 'Labour welfare fund', kind: 'DEDUCTION' },
  { code: 'TDS', label: 'TDS', kind: 'DEDUCTION' },
  { code: 'ADVANCE', label: 'Advance', kind: 'DEDUCTION' },
  { code: 'OTHER_DEDUCTION', label: 'Other deduction', kind: 'DEDUCTION' },
  { code: 'CO_PF', label: 'Employer PF', kind: 'EMPLOYER' },
  { code: 'CO_ESIC', label: 'Employer ESIC', kind: 'EMPLOYER' },
  { code: 'CO_LWF', label: 'Employer LWF', kind: 'EMPLOYER' },
  { code: 'GRATUITY', label: 'Gratuity', kind: 'EMPLOYER' },
];

export interface PayrollCycleInput {
  kind: 'CALENDAR_MONTH' | 'ANCHOR_DAY';
  anchorDay: number | null;
  payDay: number | null;
  attendanceCutoffDay: number | null;
}

export interface CreatedCompany {
  tenantId: string;
  name: string;
  userId: string;
  roles: string[];
  /** True when a company of this name already existed for this operator. */
  reused: boolean;
  kit: Record<string, number>;
}

function firstOfThisMonth(): string {
  const now = new Date();
  return `${now.getUTCFullYear()}-${String(now.getUTCMonth() + 1).padStart(2, '0')}-01`;
}

function dayOfMonth(value: unknown, field: string): number | null {
  if (value === undefined || value === null || value === '') return null;
  const day = Number(value);
  if (!Number.isInteger(day) || day < 1 || day > 31) {
    throw new BadRequestException(`${field} must be a whole day of the month between 1 and 31`);
  }
  return day;
}

function readCycle(body: Record<string, unknown>): PayrollCycleInput {
  const raw = (body.cycle ?? {}) as Record<string, unknown>;
  const kind = String(raw.kind ?? 'CALENDAR_MONTH').toUpperCase();
  if (kind !== 'CALENDAR_MONTH' && kind !== 'ANCHOR_DAY') {
    throw new BadRequestException('cycle.kind must be CALENDAR_MONTH or ANCHOR_DAY');
  }
  const anchorDay = dayOfMonth(raw.anchorDay, 'cycle.anchorDay');
  if (kind === 'ANCHOR_DAY' && anchorDay === null) {
    throw new BadRequestException('cycle.anchorDay is required when the cycle is ANCHOR_DAY');
  }
  return {
    kind,
    anchorDay,
    payDay: dayOfMonth(raw.payDay, 'cycle.payDay'),
    attendanceCutoffDay: dayOfMonth(raw.attendanceCutoffDay, 'cycle.attendanceCutoffDay'),
  };
}

function starterTemplate(companyName: string, legalEntityName: string, states: string[]): Record<string, unknown> {
  return {
    name: `${companyName} starter kit`,
    legalEntities: [{ name: legalEntityName }],
    workLocations: states.map((state) => ({
      entityName: legalEntityName,
      name: `${state} office`,
      stateCode: state,
    })),
    departments: ['Operations', 'Sales', 'Administration', 'Finance', 'Human Resources'].map((name) => ({ name })),
    designations: [
      { name: 'Staff' },
      { name: 'Supervisor', isSupervisory: true },
      { name: 'Manager', isManagerial: true },
    ],
    leaveTypes: [
      {
        code: 'PL',
        name: 'Privilege leave',
        isPaid: true,
        annualQuota: 15,
        carryForward: true,
        leaveKind: 'EARNED',
        accrualFrequency: 'MONTHLY',
        maxCarryForwardDays: 30,
        encashable: true,
      },
      {
        code: 'CL',
        name: 'Casual leave',
        isPaid: true,
        annualQuota: 12,
        carryForward: false,
        leaveKind: 'CASUAL',
        accrualFrequency: 'MONTHLY',
        encashable: false,
      },
    ],
    salaryStructures: [
      {
        name: 'Default',
        status: 'PUBLISHED',
        components: STARTER_COMPONENTS.map((component, index) => ({
          code: component.code,
          label: component.label,
          kind: component.kind,
          formula: '',
          dependsOn: [],
          roundPolicy: 'NEAREST_RUPEE',
          statutoryFlags: {},
          seq: index + 1,
        })),
      },
    ],
  };
}

@Injectable()
export class PlatformService {
  constructor(
    @Inject(DatabaseService) private readonly db: DatabaseService,
    @Inject(OperatorService) private readonly operator: OperatorService,
    @Inject(OnboardingService) private readonly onboarding: OnboardingService,
    @Inject(DocumentsService) private readonly documents: DocumentsService,
    @Inject(AdminService) private readonly admin: AdminService,
    @Inject(AuthService) private readonly auth: AuthService,
  ) {}

  async listCompanies(operatorId: string): Promise<OperatorTenant[]> {
    return this.operator.listTenants(operatorId);
  }

  /**
   * Create a company for this operator.
   *
   * Idempotent by name: creating a company whose name already exists for THIS
   * operator returns the existing one and provisions nothing, so a retried
   * request cannot produce two companies.
   */
  async createCompany(
    operatorId: string,
    body: unknown,
    actorUserId: string | null,
  ): Promise<CreatedCompany> {
    if (!body || typeof body !== 'object' || Array.isArray(body)) {
      throw new BadRequestException('body must be an object');
    }
    const input = body as Record<string, unknown>;
    const name = String(input.name ?? '').trim();
    if (name.length === 0) throw new BadRequestException('name is required');
    if (name.length > 120) throw new BadRequestException('name must be 120 characters or fewer');
    const legalEntityName = String(input.legalEntityName ?? name).trim() || name;

    const states = Array.isArray(input.states)
      ? [...new Set(input.states.map((state) => String(state).trim().toUpperCase()).filter(Boolean))]
      : [];
    if (states.length === 0) throw new BadRequestException('at least one state is required');
    for (const state of states) {
      if (!/^[A-Z]{2}$/.test(state)) {
        throw new BadRequestException(`state "${state}" must be a two-letter state code`);
      }
    }

    const payrollStartDate =
      input.payrollStartDate === undefined || input.payrollStartDate === null || input.payrollStartDate === ''
        ? firstOfThisMonth()
        : String(input.payrollStartDate);
    if (!isDateString(payrollStartDate)) {
      throw new BadRequestException('payrollStartDate must be a YYYY-MM-DD date');
    }
    const cycle = readCycle(input);

    const existing = await this.operator.listTenants(operatorId);
    const same = existing.find((tenant) => tenant.tenantName.toLowerCase() === name.toLowerCase());
    if (same && same.userId) {
      return {
        tenantId: same.tenantId,
        name: same.tenantName,
        userId: same.userId,
        roles: same.roles,
        reused: true,
        kit: {},
      };
    }

    const calendar = {
      cycle,
      payrollStartDate,
      // The cycle is recorded now and consumed by the payroll module as it
      // grows period generation; nothing reads a calendar month implicitly.
      recordedAt: new Date().toISOString(),
    };

    const tenantId = await this.db.withIdentity({}, async (client: pg.PoolClient) => {
      const { rows } = await client.query<{ id: string }>(
        `SELECT provision_tenant($1, $2::jsonb, $3::jsonb) AS id`,
        [name, JSON.stringify({}), JSON.stringify(calendar)],
      );
      return rows[0]!.id;
    });

    const roles = [...ALL_ROLES];
    const userId = await this.db.withTenant(tenantId, async (client: pg.PoolClient) => {
      let bound: string;
      try {
        bound = await this.operator.bindTenant(client, operatorId, tenantId, roles, actorUserId);
      } catch (error) {
        const code = (error as { code?: string }).code;
        if (code === '23505') {
          throw new ConflictException(
            'an account with the operator email already exists in this company; choose another name',
          );
        }
        throw error;
      }
      await writeAuditLog(client, {
        tenantId,
        actorId: bound,
        action: 'platform.tenant.created',
        entity: 'tenant',
        entityId: tenantId,
        after: { name, legalEntityName, states, payrollStartDate, cycle, roles },
      });
      return bound;
    });

    const context: TenantContext = {
      tenantId,
      userId,
      roles,
      employeeId: null,
      entityIds: null,
      reportIds: null,
      actorKind: 'TENANT_USER',
      selfEmployeeId: null,
    };

    const applied = await this.onboarding.applyTemplate(context, {
      template: starterTemplate(name, legalEntityName, states),
    });
    // The company's own employee fields: the same system set every other
    // tenant has, seeded the moment the company exists - so the first
    // employee of a new company can already carry the fields the product
    // reads by name, and the company can define its own straight away.
    await this.db.withTenant(tenantId, async (client: pg.PoolClient) => {
      await seedSystemFieldDefinitions(client, tenantId);
    });
    for (const document of STARTER_DOCUMENTS) {
      await this.documents.saveRequirement(context, {
        documentType: document.type,
        required: document.required,
      });
    }

    return { tenantId, name, userId, roles, reused: false, kit: applied.created };
  }

  /**
   * Delete (close) a company for an operator who proves BOTH that they hold
   * access to the company AND that they know their OWN Cognito login password.
   *
   * Order of operations is deliberate and fails CLOSED at every step:
   *   1. resolve the company and the operator's sign-in email (404 if the
   *      operator has no access to this company);
   *   2. verify the password against AWS Cognito Hosted UI + PKCE and verify
   *      the returned id_token signature and its `email` claim — never trust a
   *      boolean or a password from the browser without Cognito;
   *   3. ONLY after verification succeeds, write the tenant audit entry (no
   *      password and no email in the audit payload), then close the company
   *      on the owner pool and revoke its sessions and access links.
   */
  async deleteCompanyForOperator(
    operatorId: string,
    tenantId: string,
    password: string,
  ): Promise<
    | { deleted: true; closed: true; tenantId: string; tenantName: string; alreadyClosed: true }
    | {
        deleted: true;
        closed: true;
        tenantId: string;
        tenantName: string;
        sessionsRevoked: number;
        accessLinksRemoved: number;
      }
  > {
    const target = await this.admin.getOperatorTenantForClose(operatorId, tenantId);
    if (target.status === 'CLOSED') {
      return { deleted: true, closed: true, tenantId, tenantName: target.tenantName, alreadyClosed: true };
    }

    const vp = await verifyCognitoPassword(target.operatorEmail, password, {
      verifyIdToken: async (idToken: string) => {
        try {
          const claims = await this.auth.verifyTokenRaw(idToken);
          if (typeof claims.email !== 'string' || claims.email.trim() === '') return null;
          return { sub: claims.sub ?? null, userId: claims.sub ?? null, email: claims.email };
        } catch (error) {
          if (error instanceof UnauthorizedError) return null;
          throw error;
        }
      },
    });

    if (!vp.ok) {
      if (vp.reason === 'attempts_exceeded') {
        throw new HttpException(
          {
            message: 'Too many incorrect password attempts. Try again later.',
            error: 'password_attempts_exceeded',
          },
          HttpStatus.TOO_MANY_REQUESTS,
        );
      }
      if (vp.reason === 'unavailable') {
        throw new ServiceUnavailableException(
          'Password verification service unavailable — company was NOT deleted. Try again.',
        );
      }
      throw new UnauthorizedException('Incorrect password — company was NOT deleted');
    }

    await this.db.withTenant(tenantId, async (client: pg.PoolClient) => {
      await writeAuditLog(client, {
        tenantId,
        actorId: target.operatorUserId,
        action: 'platform.tenant.deleted',
        entity: 'tenant',
        entityId: tenantId,
        before: { name: target.tenantName, status: target.status },
        after: { status: 'CLOSED', passwordVerified: true },
      });
    });

    const closed = await this.admin.closeTenantCompany(operatorId, tenantId);
    return {
      deleted: true,
      closed: true,
      tenantId,
      tenantName: target.tenantName,
      sessionsRevoked: closed.sessionsRevoked,
      accessLinksRemoved: closed.accessLinksRemoved,
    };
  }
}
