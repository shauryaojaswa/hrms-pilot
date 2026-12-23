import { Body, Controller, Get, Inject, Param, Post, Put, Query, Res, UseGuards } from '@nestjs/common';
import type { Response } from 'express';
import { toJsonSafe } from '../common/serialize.js';
import { TenantGuard, requireRoles } from '../tenancy/tenant.guard.js';
import { Tenant } from '../tenancy/tenant.decorator.js';
import type { TenantContext } from '../tenancy/tenant-context.js';
import { PayrollService, type PayrollRequest } from './payroll.service.js';
import { SalaryRegisterExportService, type RegisterFormat } from './salary-register-export.js';

@Controller('v1/payroll')
@UseGuards(TenantGuard)
export class PayrollController {
  // Explicit @Inject: esbuild (used by vitest and the production bundle) does not
  // emit design:paramtypes metadata, so implicit constructor injection cannot work.
  constructor(
    @Inject(PayrollService) private readonly payroll: PayrollService,
    @Inject(SalaryRegisterExportService)
    private readonly registerExports: SalaryRegisterExportService,
  ) {}

  /** The salary register of a run as CSV / XLSX / PDF (DRAFT-watermarked until locked). */
  /** The company's payroll policy in force for a date (payroll.view). */
  @Get('policy')
  async policy(@Tenant() context: TenantContext, @Query('onDate') onDate?: string): Promise<unknown> {
    requireRoles(context, 'payroll.view');
    return toJsonSafe(await this.payroll.getPayrollPolicy(context, onDate));
  }

  /** Save an effective-dated payroll policy (payroll.run). */
  @Put('policy')
  async savePolicy(@Tenant() context: TenantContext, @Body() body: unknown): Promise<unknown> {
    requireRoles(context, 'payroll.run');
    return toJsonSafe(await this.payroll.setPayrollPolicy(context, body));
  }

  @Get('runs/:id/register.csv')
  async registerCsv(
    @Tenant() context: TenantContext,
    @Param('id') runId: string,
    @Res() response: Response,
  ): Promise<void> {
    requireRoles(context, 'payroll.export');
    await this.sendRegister(context, runId, 'csv', response);
  }

  @Get('runs/:id/register.xlsx')
  async registerXlsx(
    @Tenant() context: TenantContext,
    @Param('id') runId: string,
    @Res() response: Response,
  ): Promise<void> {
    requireRoles(context, 'payroll.export');
    await this.sendRegister(context, runId, 'xlsx', response);
  }

  @Get('runs/:id/register.pdf')
  async registerPdf(
    @Tenant() context: TenantContext,
    @Param('id') runId: string,
    @Res() response: Response,
  ): Promise<void> {
    requireRoles(context, 'payroll.export');
    await this.sendRegister(context, runId, 'pdf', response);
  }

  private async sendRegister(
    context: TenantContext,
    runId: string,
    format: RegisterFormat,
    response: Response,
  ): Promise<void> {
    const file = await this.registerExports.export(context, runId, format);
    response
      .status(200)
      .type(file.contentType)
      .setHeader('content-disposition', `attachment; filename="${file.filename}"`)
      .setHeader('x-content-type-options', 'nosniff')
      .setHeader('cache-control', 'no-store')
      .setHeader('x-hrms-run-locked', file.locked ? 'true' : 'false')
      .setHeader('x-hrms-sha256', file.sha256)
      .send(file.body);
  }

  /** Compute without writing anything — used by the UI preview and the
   *  golden-dataset reconciliation against the incumbent payroll. */
  @Post('preview')
  async preview(
    @Tenant() context: TenantContext,
    @Body() body: PayrollRequest,
  ): Promise<unknown> {
    requireRoles(context, 'payroll.run');
    return toJsonSafe(await this.payroll.preview(context, body));
  }

  /** Compute and persist an immutable run. */
  @Post('runs')
  async createRun(
    @Tenant() context: TenantContext,
    @Body() body: PayrollRequest,
    @Query('sync') sync: string | undefined,
  ): Promise<unknown> {
    requireRoles(context, 'payroll.run');
    const request = body ?? ({} as PayrollRequest);
    if (sync !== undefined) {
      request.sync = sync === 'true' || sync === '1';
    }
    return toJsonSafe(await this.payroll.createRun(context, request));
  }

  /** Maker-checker approval — a second, different user signs the run off. */
  @Post('runs/:id/approve')
  async approve(
    @Tenant() context: TenantContext,
    @Param('id') runId: string,
    @Body() body: { acknowledgedWarnings?: string[] } = {},
  ): Promise<unknown> {
    requireRoles(context, 'payroll.approve');
    return toJsonSafe(await this.payroll.approve(context, runId, body?.acknowledgedWarnings));
  }

  /** The tenant's runs, newest first ? the payroll history screen. */
  @Get('runs')
  async listRuns(
    @Tenant() context: TenantContext,
    @Query('year') year: string | undefined,
    @Query('month') month: string | undefined,
    @Query('status') status: string | undefined,
  ): Promise<unknown> {
    requireRoles(context, 'payroll.view');
    const runs = await this.payroll.listRuns(context, {
      year: year === undefined ? undefined : Number(year),
      month: month === undefined ? undefined : Number(month),
      status,
    });
    return toJsonSafe({ items: runs, total: runs.length, page: 1, pageSize: runs.length });
  }

  /** Lock an approved run: the month's numbers become final. */
  @Post('runs/:id/lock')
  async lock(@Tenant() context: TenantContext, @Param('id') runId: string): Promise<unknown> {
    requireRoles(context, 'payroll.approve');
    return toJsonSafe(await this.payroll.lock(context, runId));
  }

  /** The run, its money lines and its statements. */
  @Get('runs/:id')
  async getRun(
    @Tenant() context: TenantContext,
    @Param('id') runId: string,
  ): Promise<unknown> {
    requireRoles(context, 'payroll.view');
    return toJsonSafe(await this.payroll.getRun(context, runId));
  }

  /** Per-employee, per-component variance vs the previous run. */
  @Get('runs/:id/variance')
  async getVariance(
    @Tenant() context: TenantContext,
    @Param('id') runId: string,
  ): Promise<unknown> {
    requireRoles(context, 'payroll.view');
    return toJsonSafe(await this.payroll.getVariance(context, runId));
  }

  /** Classify an unexplained variance line. */
  @Post('runs/:id/variance/:employeeId/:componentCode/classify')
  async classifyVariance(
    @Tenant() context: TenantContext,
    @Param('id') runId: string,
    @Param('employeeId') employeeId: string,
    @Param('componentCode') componentCode: string,
    @Body() body: { classification: string; note: string },
  ): Promise<unknown> {
    requireRoles(context, 'payroll.view');
    return toJsonSafe(await this.payroll.classifyVariance(context, runId, employeeId, componentCode, body ?? ({} as any)));
  }
}
