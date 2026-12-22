/**
 * THE EMPLOYEE'S ONBOARDING, ADMIN SIDE (design §3.7 F7, master prompt B5).
 *
 * THE ROUTES
 *
 *   GET  /v1/employees/:id/onboarding                        the checklist and the three gates
 *   GET  /v1/employees/:id/onboarding/overrides              every override of this employee
 *   GET  /v1/employees/:id/onboarding/override-requests      every request of this employee
 *   POST /v1/employees/:id/onboarding/overrides              ASK for an override (the maker)
 *   POST /v1/employees/:id/onboarding/overrides/:rid/approve  approve it (the checker)
 *   POST /v1/employees/:id/onboarding/overrides/:rid/reject   refuse it (the checker)
 *   POST /v1/employees/:id/onboarding/overrides/:oid/revoke   revoke a granted override
 *
 * DENY BY DEFAULT
 *
 * Asking for an override needs `hr.write` AND `payroll.run` (design §3.7):
 * the decision lets payroll proceed for an employee whose onboarding is
 * incomplete, so it is a payroll decision as much as an HR one, and the
 * design asks for both.
 *
 * A SELF-BOUND EMPLOYEE CANNOT GRANT ONE. The self principal's
 * `selfEmployeeId` must be null on this route - an employee who is missing
 * their own Aadhaar must not be able to say so. The refusal is audited.
 *
 * THE OVERRIDE IS NOT A VERIFICATION
 *
 * Nothing here writes to `employee_documents`. The route opens the third
 * gate - processing - and the response says which gate it opened and that
 * the identity is still NOT verified.
 *
 * TWO PEOPLE, NOT ONE (master prompt B5)
 *
 * `POST .../overrides` does NOT open the gate: it records a REQUEST with the
 * reason and the snapshot of what was missing. A DIFFERENT person approves it
 * at `POST .../overrides/:rid/approve`, and only then does the override
 * exist and the processing gate open. The requester cannot approve their own
 * request, and the database refuses it too.
 */
import {
  BadRequestException,
  Body,
  Controller,
  Get,
  Inject,
  Param,
  Post,
  UseGuards,
} from '@nestjs/common';
import { toJsonSafe } from '../common/serialize.js';
import { isUuid } from '../common/validation.js';
import { TenantGuard, requireRoles } from '../tenancy/tenant.guard.js';
import { Tenant } from '../tenancy/tenant.decorator.js';
import type { TenantContext } from '../tenancy/tenant-context.js';
import { OnboardingOverrideService } from './override.service.js';
import { ReadinessService } from './readiness.service.js';

@Controller('v1/employees')
@UseGuards(TenantGuard)
export class EmployeeOnboardingController {
  constructor(
    @Inject(ReadinessService) private readonly readiness: ReadinessService,
    @Inject(OnboardingOverrideService) private readonly overrides: OnboardingOverrideService,
  ) {}

  /**
   * The checklist and the THREE gates.
   *
   * Three answers, three sets of words: what is on file, what a provider has
   * confirmed, and whether payroll may proceed. They are never merged, and
   * the processing answer names the override when an override is what opened
   * it.
   *
   * The administrator's answer also carries the override REQUESTS, because a
   * request that nobody can see is a request that never gets decided.
   */
  @Get(':id/onboarding')
  async onboarding(@Tenant() context: TenantContext, @Param('id') id: string): Promise<unknown> {
    if (!isUuid(id)) throw new BadRequestException('id must be a uuid');
    const isSelf = context.selfEmployeeId === id || context.employeeId === id;
    if (!isSelf) requireRoles(context, 'hr.view');
    const checklist = await this.readiness.checklist(context, id, isSelf ? 'EMPLOYEE' : 'TENANT');
    if (isSelf) return toJsonSafe(checklist);
    const requests = await this.overrides.listRequests(context, id);
    return toJsonSafe({ ...checklist, overrideRequests: requests });
  }

  /** Every override of this employee, newest first. */
  @Get(':id/onboarding/overrides')
  async listOverrides(
    @Tenant() context: TenantContext,
    @Param('id') id: string,
  ): Promise<unknown> {
    requireRoles(context, 'hr.view');
    if (!isUuid(id)) throw new BadRequestException('id must be a uuid');
    return toJsonSafe({ items: await this.overrides.list(context, id) });
  }

  /**
   * Every override REQUEST of this employee, newest first.
   *
   * A request carries the reason and the snapshot the maker saw, so the
   * checker can judge exactly what was asked for.
   */
  @Get(':id/onboarding/override-requests')
  async listOverrideRequests(
    @Tenant() context: TenantContext,
    @Param('id') id: string,
  ): Promise<unknown> {
    requireRoles(context, 'hr.view');
    if (!isUuid(id)) throw new BadRequestException('id must be a uuid');
    return toJsonSafe({ items: await this.overrides.listRequests(context, id) });
  }

  /**
   * ASK for an override - the maker's half.
   *
   * The body carries the reason, and it is REQUIRED: an override without a
   * reason is refused, audited and not written.
   *
   * Nothing is opened here. The answer is a PENDING request, and a second
   * person has to approve it.
   */
  @Post(':id/onboarding/overrides')
  async request(
    @Tenant() context: TenantContext,
    @Param('id') id: string,
    @Body() body: unknown,
  ): Promise<unknown> {
    if (!isUuid(id)) throw new BadRequestException('id must be a uuid');
    await this.overrides.assertAuthority(context, id);
    const input = (body && typeof body === 'object' ? body : {}) as Record<string, unknown>;
    const snapshot = await this.readiness.snapshot(context, id);
    const requested = await this.overrides.request(context, id, input, snapshot);
    return toJsonSafe(requested);
  }

  /**
   * APPROVE an override request - the checker's half.
   *
   * The approver must not be the requester. The service refuses that, the
   * database refuses it too, and the refusal is audited.
   */
  @Post(':id/onboarding/overrides/:requestId/approve')
  async approve(
    @Tenant() context: TenantContext,
    @Param('id') id: string,
    @Param('requestId') requestId: string,
  ): Promise<unknown> {
    if (!isUuid(id)) throw new BadRequestException('id must be a uuid');
    if (!isUuid(requestId)) throw new BadRequestException('requestId must be a uuid');
    await this.overrides.assertAuthority(context, id);
    const snapshot = await this.readiness.snapshot(context, id);
    return toJsonSafe(await this.overrides.approve(context, id, requestId, snapshot));
  }

  /** REFUSE an override request. A refusal is a decision, so it needs a reason. */
  @Post(':id/onboarding/overrides/:requestId/reject')
  async reject(
    @Tenant() context: TenantContext,
    @Param('id') id: string,
    @Param('requestId') requestId: string,
    @Body() body: unknown,
  ): Promise<unknown> {
    if (!isUuid(id)) throw new BadRequestException('id must be a uuid');
    if (!isUuid(requestId)) throw new BadRequestException('requestId must be a uuid');
    await this.overrides.assertAuthority(context, id);
    const input = (body && typeof body === 'object' ? body : {}) as Record<string, unknown>;
    return toJsonSafe(
      await this.overrides.reject(context, id, requestId, input.reason),
    );
  }

  /** Revoke a granted override. */
  @Post(':id/onboarding/overrides/:overrideId/revoke')
  async revoke(
    @Tenant() context: TenantContext,
    @Param('id') id: string,
    @Param('overrideId') overrideId: string,
    @Body() body: unknown,
  ): Promise<unknown> {
    if (!isUuid(id)) throw new BadRequestException('id must be a uuid');
    if (!isUuid(overrideId)) throw new BadRequestException('overrideId must be a uuid');
    await this.overrides.assertAuthority(context, id);
    const input = (body && typeof body === 'object' ? body : {}) as Record<string, unknown>;
    const reason = typeof input.reason === 'string' ? input.reason : '';
    return toJsonSafe(await this.overrides.revoke(context, id, overrideId, reason));
  }
}
