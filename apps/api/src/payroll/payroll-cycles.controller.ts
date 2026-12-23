import { Body, Controller, Get, Inject, Post, Query, UseGuards } from '@nestjs/common';
import { toJsonSafe } from '../common/serialize.js';
import { TenantGuard, requireRoles } from '../tenancy/tenant.guard.js';
import { Tenant } from '../tenancy/tenant.decorator.js';
import type { TenantContext } from '../tenancy/tenant-context.js';
import { PayrollCyclesService } from './payroll-cycles.service.js';

/**
 * The company's payroll cycle and the periods generated from it.
 *
 * Roles follow the payroll policy endpoints: reading is `payroll.view`,
 * changing configuration is `payroll.run` - one owner role for payroll setup.
 * The methods live in their own controller (not payroll.controller.ts) so the
 * cycle surface stays in one file.
 */
@Controller('v1/payroll')
@UseGuards(TenantGuard)
export class PayrollCyclesController {
  // Explicit @Inject: esbuild (vitest and the production bundle) does not emit
  // design:paramtypes metadata, so implicit constructor injection cannot work.
  constructor(@Inject(PayrollCyclesService) private readonly cycles: PayrollCyclesService) {}

  /** The tenant's effective-dated cycle versions (or the tenant calendar fallback). */
  @Get('cycles')
  async listCycles(@Tenant() context: TenantContext): Promise<unknown> {
    requireRoles(context, 'payroll.view');
    return toJsonSafe(await this.cycles.listCycles(context));
  }

  /** Persist a new cycle version; the previous open one is closed, never edited. */
  @Post('cycles')
  async createCycle(@Tenant() context: TenantContext, @Body() body: unknown): Promise<unknown> {
    requireRoles(context, 'payroll.run');
    return toJsonSafe(await this.cycles.createCycle(context, body));
  }

  /** The stored payroll periods, ordered by start date. */
  @Get('periods')
  async listPeriods(
    @Tenant() context: TenantContext,
    @Query('from') from?: string,
    @Query('to') to?: string,
    @Query('month') month?: string,
  ): Promise<unknown> {
    requireRoles(context, 'payroll.view');
    return toJsonSafe(await this.cycles.listPeriods(context, { from, to, month }));
  }

  /** Generate the windows of a range from the cycle and store the missing ones. */
  @Post('cycles/periods/generate')
  async generatePeriods(@Tenant() context: TenantContext, @Body() body: unknown): Promise<unknown> {
    requireRoles(context, 'payroll.run');
    return toJsonSafe(await this.cycles.generatePeriods(context, body));
  }
}
