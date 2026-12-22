/**
 * THE PRE-FLIGHT SURFACE OF THE DOCUMENTS GATE (master prompt B5).
 *
 * THE ROUTES
 *
 *   GET /v1/onboarding/preflight            the DOCUMENTS_INCOMPLETE findings
 *   GET /v1/onboarding/override-requests    the override requests of the tenant
 *
 * WHY A SEPARATE PRE-FLIGHT ROUTE
 *
 * The pre-flight report the payroll already has lives in the validation
 * module, and it is about the whole month: salary, attendance, bank
 * accounts, TDS. The documents gate is one more answer to "what is wrong
 * before the month is run", and it is computed by the onboarding module,
 * which is where the override lives.
 *
 * The finding shape is the validation module's own shape, so the two can be
 * merged into one report without reshaping anything - that merge is a change
 * to the validation module, which is another lane's file, and it is listed
 * in the handover.
 *
 * AN OVERRIDE IS LOUD
 *
 * A finding whose employee is covered by an audited override stays in the
 * report as a WARNING, with the override's id, actor, date and reason. It is
 * never removed: an override is a decision somebody made in writing, and the
 * reader of the report has to be able to see it.
 */
import { BadRequestException, Controller, Get, Inject, Query, UseGuards } from '@nestjs/common';
import { toJsonSafe } from '../common/serialize.js';
import { isUuid } from '../common/validation.js';
import { TenantGuard, requireRoles } from '../tenancy/tenant.guard.js';
import { Tenant } from '../tenancy/tenant.decorator.js';
import type { TenantContext } from '../tenancy/tenant-context.js';
import { OnboardingOverrideService } from './override.service.js';
import { OnboardingPreflightService } from './preflight.service.js';

@Controller('v1/onboarding')
@UseGuards(TenantGuard)
export class OnboardingPreflightController {
  constructor(
    @Inject(OnboardingPreflightService) private readonly preflight: OnboardingPreflightService,
    @Inject(OnboardingOverrideService) private readonly overrides: OnboardingOverrideService,
  ) {}

  /**
   * The documents gate, as pre-flight findings.
   *
   * `period` is optional: with one, only the employees in service during
   * that month are considered. `employeeId` is optional too: it narrows the
   * report to one employee.
   */
  @Get('preflight')
  async report(
    @Tenant() context: TenantContext,
    @Query('period') period?: string,
    @Query('employeeId') employeeId?: string,
  ): Promise<unknown> {
    requireRoles(context, 'payroll.view');
    if (employeeId !== undefined && !isUuid(employeeId)) {
      throw new BadRequestException('employeeId must be a uuid');
    }
    return toJsonSafe(await this.preflight.findings(context, period, employeeId));
  }

  /**
   * Every override request of the tenant, the pending ones first.
   *
   * A request is a decision waiting for a second person, so the checker has
   * to be able to find it.
   */
  @Get('override-requests')
  async requests(@Tenant() context: TenantContext): Promise<unknown> {
    requireRoles(context, 'hr.view');
    return toJsonSafe({ items: await this.overrides.listRequests(context) });
  }
}
