import { Body, Controller, Get, Inject, Param, Post, Query, UseGuards } from '@nestjs/common';
import { toJsonSafe } from '../common/serialize.js';
import { TenantGuard, requireRoles } from '../tenancy/tenant.guard.js';
import { Tenant } from '../tenancy/tenant.decorator.js';
import type { TenantContext } from '../tenancy/tenant-context.js';
import { PerquisitesService } from './perquisites.service.js';

/**
 * Perquisite (Rule 15) & LTA (Rule 278) valuation inputs for one employee and
 * payroll period (F-33 / F-37). Money in request bodies is integer paise strings.
 */
@Controller('v1/employees/:employeeId/perquisite-inputs')
@UseGuards(TenantGuard)
export class PerquisitesController {
  constructor(@Inject(PerquisitesService) private readonly service: PerquisitesService) {}

  @Get()
  async get(
    @Tenant() context: TenantContext,
    @Param('employeeId') employeeId: string,
    @Query('periodStart') periodStart?: string,
    @Query('periodEnd') periodEnd?: string,
  ): Promise<unknown> {
    requireRoles(context, 'payroll.view');
    return toJsonSafe(await this.service.get(context, employeeId, periodStart, periodEnd));
  }

  @Post()
  async save(
    @Tenant() context: TenantContext,
    @Param('employeeId') employeeId: string,
    @Body() body: unknown,
  ): Promise<unknown> {
    requireRoles(context, 'payroll.run');
    return toJsonSafe(await this.service.save(context, employeeId, body));
  }
}
