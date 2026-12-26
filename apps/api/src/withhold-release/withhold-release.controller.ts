import { Body, Controller, Get, Inject, Param, Post, UseGuards } from '@nestjs/common';
import { toJsonSafe } from '../common/serialize.js';
import { TenantGuard, requireRoles } from '../tenancy/tenant.guard.js';
import { Tenant } from '../tenancy/tenant.decorator.js';
import type { TenantContext } from '../tenancy/tenant-context.js';
import { WithholdReleaseService } from './withhold-release.service.js';

/**
 * Salary net-pay withhold/release liability ledger (CoW s.17 guard; SQL 0093).
 * Records liabilities only — NEVER initiates bank payment (`bank_payment=false`).
 */
@Controller('v1/withhold-release')
@UseGuards(TenantGuard)
export class WithholdReleaseController {
  constructor(@Inject(WithholdReleaseService) private readonly service: WithholdReleaseService) {}

  @Get('employees/:employeeId')
  async list(@Tenant() context: TenantContext, @Param('employeeId') employeeId: string): Promise<unknown> {
    requireRoles(context, 'payroll.view');
    return toJsonSafe(await this.service.list(context, employeeId));
  }

  @Post('withhold')
  async withhold(@Tenant() context: TenantContext, @Body() body: unknown): Promise<unknown> {
    requireRoles(context, 'payroll.approve');
    return toJsonSafe(await this.service.withhold(context, body));
  }

  @Post('release')
  async release(@Tenant() context: TenantContext, @Body() body: unknown): Promise<unknown> {
    requireRoles(context, 'payroll.approve');
    return toJsonSafe(await this.service.release(context, body));
  }
}
