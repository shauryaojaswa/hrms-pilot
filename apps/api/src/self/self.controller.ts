/**
 * The self surface: `v1/self`.
 *
 * THE RULE OF THIS SURFACE
 *
 * No route under it takes an employee id - not in the path, not in the body,
 * not in a query string. The employee is whatever the session resolves to.
 * There is no "get employee X" here, because a self-service caller must not
 * be able to NAME someone else: there would be nothing left to compare.
 *
 * A route table test (`apps/api/test/unit/self-route-table.test.ts`) walks
 * the router and fails if a route under `v1/self` ever declares an employee
 * id parameter, and an integration test proves that an `employeeId` in a
 * query string changes nothing.
 */
import { Controller, Get, Inject, Query, UseGuards } from '@nestjs/common';
import { toJsonSafe } from '../common/serialize.js';
import { TenantGuard } from '../tenancy/tenant.guard.js';
import { Tenant } from '../tenancy/tenant.decorator.js';
import type { TenantContext } from '../tenancy/tenant-context.js';
import { SelfPrincipalGuard } from './self-principal.guard.js';
import { SelfService } from './self.service.js';

@Controller('v1/self')
@UseGuards(TenantGuard, SelfPrincipalGuard)
export class SelfController {
  constructor(@Inject(SelfService) private readonly self: SelfService) {}

  /** The caller's own employee record. */
  @Get('profile')
  async profile(@Tenant() ctx: TenantContext): Promise<unknown> {
    return toJsonSafe(await this.self.profile(ctx));
  }

  /** The caller's own salary versions. */
  @Get('salary-versions')
  async salaryVersions(@Tenant() ctx: TenantContext): Promise<unknown> {
    return toJsonSafe(await this.self.salaryVersions(ctx));
  }

  /** The caller's own payslips. */
  @Get('payslips')
  async payslips(@Tenant() ctx: TenantContext): Promise<unknown> {
    return toJsonSafe(await this.self.payslips(ctx));
  }

  /** The caller's own leave requests. */
  @Get('leave-requests')
  async leaveRequests(@Tenant() ctx: TenantContext): Promise<unknown> {
    return toJsonSafe(await this.self.leaveRequests(ctx));
  }

  /**
   * The caller's own attendance, for a bounded range.
   *
   * `from`/`to` are the only filters: there is no employee id here and there
   * never can be - the employee is the session, and the route table test
   * fails the build if a `v1/self` route ever declares one.
   */
  @Get('attendance')
  async attendance(
    @Tenant() ctx: TenantContext,
    @Query('from') from?: string,
    @Query('to') to?: string,
  ): Promise<unknown> {
    return toJsonSafe(await this.self.attendance(ctx, from, to));
  }

  /** The caller's own leave balance, by leave type. */
  @Get('leave-balances')
  async leaveBalances(@Tenant() ctx: TenantContext): Promise<unknown> {
    return toJsonSafe(await this.self.leaveBalances(ctx));
  }

  /** The caller's own tax declarations: the current one and its history. */
  @Get('tds-declarations')
  async tdsDeclarations(@Tenant() ctx: TenantContext): Promise<unknown> {
    return toJsonSafe(await this.self.tdsDeclarations(ctx));
  }
}
