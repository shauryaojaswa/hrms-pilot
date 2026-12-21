/**
 * THE EMPLOYEE'S ONBOARDING, ADMIN SIDE (design §3.7 F7).
 *
 * THE ROUTES
 *
 *   GET  /v1/employees/:id/onboarding                     the checklist and the three gates
 *   GET  /v1/employees/:id/onboarding/overrides           every override of this employee
 *   POST /v1/employees/:id/onboarding/overrides           grant an override
 *   POST /v1/employees/:id/onboarding/overrides/:oid/revoke  revoke an override
 *
 * DENY BY DEFAULT
 *
 * Granting an override needs `hr.write` AND `payroll.run` (design §3.7):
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
   */
  @Get(':id/onboarding')
  async onboarding(@Tenant() context: TenantContext, @Param('id') id: string): Promise<unknown> {
    if (!isUuid(id)) throw new BadRequestException('id must be a uuid');
    if (context.selfEmployeeId === id || context.employeeId === id) {
      return toJsonSafe(await this.readiness.checklist(context, id, 'EMPLOYEE'));
    }
    requireRoles(context, 'hr.view');
    return toJsonSafe(await this.readiness.checklist(context, id, 'TENANT'));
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
   * Grant an override.
   *
   * The body carries the reason, and it is REQUIRED: an override without a
   * reason is refused, audited and not written.
   */
  @Post(':id/onboarding/overrides')
  async grant(
    @Tenant() context: TenantContext,
    @Param('id') id: string,
    @Body() body: unknown,
  ): Promise<unknown> {
    if (!isUuid(id)) throw new BadRequestException('id must be a uuid');
    await this.overrides.assertAuthority(context, id);
    const input = (body && typeof body === 'object' ? body : {}) as Record<string, unknown>;
    const snapshot = await this.readiness.snapshot(context, id);
    const granted = await this.overrides.grant(context, id, input, snapshot);
    return toJsonSafe(granted);
  }

  /** Revoke an override. */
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
