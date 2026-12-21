import { Controller, ForbiddenException, Get, Param, Res, UseGuards } from '@nestjs/common';
import type { Response } from 'express';
import { toJsonSafe } from '../common/serialize.js';
import { TenantGuard, requireRoles } from '../tenancy/tenant.guard.js';
import { Tenant } from '../tenancy/tenant.decorator.js';
import type { TenantContext } from '../tenancy/tenant-context.js';
import { derivePayslipPassword } from './payslip-password.js';

/**
 * The password that opens a payslip PDF.
 *
 * A protected document the employee cannot open is worse than an unprotected
 * one, so the employee is TOLD the password. This is where it is told: the
 * self-service portal asks for it and shows it, and the portal shows it next
 * to the download button so nobody has to guess and nobody has to open a
 * ticket to find out.
 *
 * THE RESPONSE IS NEVER CACHED. A salary secret in a cache is a salary
 * secret on a disk somebody else can read, so this response says `no-store`,
 * and so does every response that carries a payslip.
 *
 * THE PASSWORD IS NOT LOGGED, NOT IN A URL AND NOT IN AN ERROR. It is in the
 * body of this response and nowhere else - which is the one place it has to
 * be, because the employee has to be given it.
 *
 * WHO MAY ASK. An employee may ask for their own password: that is the
 * self-service path. Somebody with `payroll.view` may ask for an employee's
 * password, because the payroll manager is the one who tells a new joiner
 * what their password is - the same job the manager has with every other
 * credential the employee is given.
 */
@Controller('v1/payroll/payslip-password')
@UseGuards(TenantGuard)
export class PayslipPasswordController {
  /**
   * The caller's own payslip password.
   *
   * Only a caller bound to an employee has one: an administrator who is not
   * bound to an employee is nobody's employee.
   */
  @Get()
  async getOwnPassword(
    @Tenant() context: TenantContext,
    @Res() response: Response,
  ): Promise<void> {
    if (!context.employeeId) {
      throw new ForbiddenException('no employee is bound to this account');
    }
    this.send(response, context.tenantId, context.employeeId);
  }

  /** An employee's payslip password, for the payroll manager to pass on. */
  @Get(':employeeId')
  async getEmployeePassword(
    @Tenant() context: TenantContext,
    @Param('employeeId') employeeId: string,
    @Res() response: Response,
  ): Promise<void> {
    if (context.employeeId !== employeeId) requireRoles(context, 'payroll.view');
    this.send(response, context.tenantId, employeeId);
  }

  private send(response: Response, tenantId: string, employeeId: string): void {
    response
      .status(200)
      .type('application/json')
      // A salary secret must not sit in a cache.
      .setHeader('cache-control', 'no-store')
      .send(JSON.stringify(toJsonSafe({ password: derivePayslipPassword(tenantId, employeeId) })));
  }
}
