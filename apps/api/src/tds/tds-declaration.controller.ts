import { BadRequestException, Body, Controller, Get, Inject, Param, Post, Query, UseGuards } from '@nestjs/common';
import { toJsonSafe } from '../common/serialize.js';
import { isUuid } from '../common/validation.js';
import { TenantGuard, requireRoles } from '../tenancy/tenant.guard.js';
import { Tenant } from '../tenancy/tenant.decorator.js';
import type { TenantContext } from '../tenancy/tenant-context.js';
import { TdsDeclarationsService } from './tds-declaration.service.js';

/**
 * Employee TDS declarations (API-CONTRACT.md):
 *   GET  /v1/employees/:id/tds-declaration
 *   POST /v1/employees/:id/tds-declaration   (hr.write)
 *
 * The declaration is employee-supplied data, not a payroll computation: it is
 * validated (regime, YYYY-YY year, integer-string paise) and stored as history.
 */
@Controller('v1/employees')
@UseGuards(TenantGuard)
export class TdsDeclarationsController {
  constructor(@Inject(TdsDeclarationsService) private readonly declarations: TdsDeclarationsService) {}

  @Get(':id/tds-declaration')
  async get(
    @Tenant() context: TenantContext,
    @Param('id') employeeId: string,
    @Query('financialYear') financialYear?: string,
  ): Promise<unknown> {
    requireRoles(context, 'hr.view');
    this.requireEmployeeId(employeeId);
    return toJsonSafe(await this.declarations.get(context, employeeId, financialYear));
  }

  @Post(':id/tds-declaration')
  async record(
    @Tenant() context: TenantContext,
    @Param('id') employeeId: string,
    @Body() body: unknown,
  ): Promise<unknown> {
    requireRoles(context, 'hr.write');
    this.requireEmployeeId(employeeId);
    return toJsonSafe(await this.declarations.record(context, employeeId, body));
  }

  /** A malformed uuid must be a 400, never a 500 from Postgres. */
  private requireEmployeeId(employeeId: string): void {
    if (!isUuid(employeeId)) throw new BadRequestException('employee id must be a uuid');
  }
}
