/**
 * THE TAX CERTIFICATE, EMPLOYER SIDE.
 *
 *   GET  /v1/employees/:employeeId/tds-form16            the certificate, as data
 *   GET  /v1/employees/:employeeId/tds-form16/download   the certificate, as a file
 *   POST /v1/employees/:employeeId/tds-form16            issue it (record the signer)
 *
 * WHO MAY DO WHAT
 *
 *   Issuing needs `hr.write` AND `payroll.view`: the certificate states
 *   payroll figures, and a person who may not see the payroll may not put
 *   them into the world. Reading needs `hr.view`.
 *
 * THE FILE IS LABELLED UNVERIFIED
 *
 * The layout has never been validated against the Income Tax Department
 * portal, and no FVU validation has been run over this statutory family. The
 * file says so at the top, the response carries `x-hrms-verification:
 * UNVERIFIED`, and the screen says so too.
 */
import {
  BadRequestException,
  Controller,
  Get,
  Inject,
  Param,
  Post,
  Query,
  Res,
  UseGuards,
} from '@nestjs/common';import type { Response } from 'express';
import { toJsonSafe } from '../common/serialize.js';
import { isUuid, ValidationError } from '../common/validation.js';
import { TenantGuard, requireRoles } from '../tenancy/tenant.guard.js';
import { Tenant } from '../tenancy/tenant.decorator.js';
import type { TenantContext } from '../tenancy/tenant-context.js';
import { Form16Service } from './form16.service.js';
import { safeFileName, type Form16FileFormat } from './form16.model.js';
import { currentFinancialYear, requireFinancialYear } from './tds-declaration.validation.js';

@Controller('v1/employees')
@UseGuards(TenantGuard)
export class TdsForm16Controller {
  constructor(@Inject(Form16Service) private readonly form16: Form16Service) {}

  /** The certificate for one employee, as data. */
  @Get(':employeeId/tds-form16')
  async read(
    @Tenant() context: TenantContext,
    @Param('employeeId') employeeId: string,
    @Query('financialYear') financialYear?: string,
  ): Promise<unknown> {
    requireRoles(context, 'hr.view');
    this.requireEmployeeId(employeeId);
    const year = this.year(financialYear);
    return toJsonSafe(await this.form16.build(context, employeeId, year));
  }

  /** The certificate as a file. */
  @Get(':employeeId/tds-form16/download')
  async download(
    @Tenant() context: TenantContext,
    @Param('employeeId') employeeId: string,
    @Query('financialYear') financialYear: string | undefined,
    @Query('format') format: string | undefined,
    @Res() response: Response,
  ): Promise<void> {
    requireRoles(context, 'hr.view');
    this.requireEmployeeId(employeeId);
    const year = this.year(financialYear);
    const file = await this.form16.file(context, employeeId, year, this.format(format));
    response
      .status(200)
      .type(file.contentType)
      .setHeader('content-disposition', `attachment; filename="${safeFileName(file.fileName)}"`)
      .setHeader('x-content-type-options', 'nosniff')
      .setHeader('cache-control', 'no-store')
      .setHeader('x-hrms-verification', 'UNVERIFIED')
      .setHeader('x-hrms-signature', 'signature placeholder - not a digital signature')
      .send(file.body);
  }

  /**
   * Issue the certificate: record who signed it.
   *
   * The record is a tamper-evident digest and the issuer's name - NOT a
   * digital signature, and the document says so where the signature would be.
   */
  @Post(':employeeId/tds-form16')
  async issue(
    @Tenant() context: TenantContext,
    @Param('employeeId') employeeId: string,
    @Query('financialYear') financialYear?: string,
  ): Promise<unknown> {
    requireRoles(context, 'hr.write', 'payroll.view');
    this.requireEmployeeId(employeeId);
    const year = this.year(financialYear);
    return toJsonSafe(await this.form16.issue(context, employeeId, year));
  }

  private requireEmployeeId(employeeId: string): void {
    if (!isUuid(employeeId)) throw new BadRequestException('employee id must be a uuid');
  }

  private year(financialYear?: string): string {
    if (financialYear === undefined || financialYear === '') return currentFinancialYear();
    try {
      return requireFinancialYear(financialYear, 'financialYear');
    } catch (error) {
      if (error instanceof ValidationError) throw new BadRequestException(error.message);
      throw error;
    }
  }

  private format(format?: string): Form16FileFormat {
    if (format === undefined || format === '') return 'html';
    if (format === 'html' || format === 'pdf') return format;
    throw new BadRequestException('format must be html or pdf');
  }
}
