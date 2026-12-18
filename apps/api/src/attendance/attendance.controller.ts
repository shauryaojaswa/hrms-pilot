import { Body, Controller, Get, Inject, Param, Post, Query, UseGuards, UseInterceptors, UploadedFile } from '@nestjs/common';
import { FileInterceptor } from '@nestjs/platform-express';
import { toJsonSafe } from '../common/serialize.js';
import { TenantGuard, requireRoles } from '../tenancy/tenant.guard.js';
import { Tenant } from '../tenancy/tenant.decorator.js';
import type { TenantContext } from '../tenancy/tenant-context.js';
import { AttendanceService } from './attendance.service.js';

@Controller('v1/attendance')
@UseGuards(TenantGuard)
export class AttendanceController {
  constructor(@Inject(AttendanceService) private readonly svc: AttendanceService) {}

  @Get('sheet')
  async sheet(
    @Tenant() context: TenantContext,
    @Query('employeeId') employeeId: string,
    @Query('periodStart') periodStart: string,
    @Query('periodEnd') periodEnd: string,
  ): Promise<unknown> {
    if (context.employeeId !== employeeId) requireRoles(context, 'hr.view');
    return toJsonSafe(await this.svc.getSheet(context, employeeId, periodStart, periodEnd));
  }

  @Post('days')
  async days(
    @Tenant() context: TenantContext,
    @Body() body: { days: any[] },
  ): Promise<unknown> {
    requireRoles(context, 'hr.write');
    return toJsonSafe(await this.svc.upsertDays(context, body?.days ?? []));
  }

  @Post('import')
  @UseInterceptors(FileInterceptor('file'))
  async importCsv(
    @Tenant() context: TenantContext,
    @UploadedFile() file?: { buffer: Buffer },
    @Body() body?: any,
  ): Promise<unknown> {
    requireRoles(context, 'hr.write');
    let csv = '';
    if (file?.buffer) csv = file.buffer.toString('utf8');
    else if (typeof body === 'string') csv = body;
    else if (body?.csv) csv = String(body.csv);
    else if (body) {
      // maybe raw text sent as body
      try { csv = JSON.stringify(body); } catch { csv = String(body); }
    }
    return toJsonSafe(await this.svc.importCsv(context, csv));
  }

  @Get('punches')
  async punches(
    @Tenant() context: TenantContext,
    @Query('employeeId') employeeId: string,
    @Query('from') from: string,
    @Query('to') to: string,
  ): Promise<unknown> {
    if (context.employeeId !== employeeId) requireRoles(context, 'hr.view');
    return toJsonSafe(await this.svc.getPunches(context, employeeId, from, to));
  }

  @Post('lock')
  async lock(
    @Tenant() context: TenantContext,
    @Body() body: { periodStart: string; periodEnd: string },
  ): Promise<unknown> {
    requireRoles(context, 'hr.write');
    return toJsonSafe(await this.svc.lockPeriod(context, body.periodStart, body.periodEnd));
  }

  // --- Regularizations (maker-checker) ---

  @Get('regularizations')
  async listRegularizations(
    @Tenant() context: TenantContext,
    @Query('employeeId') employeeId?: string,
    @Query('status') status?: string,
    @Query('from') from?: string,
    @Query('to') to?: string,
  ): Promise<unknown> {
    requireRoles(context, 'hr.view');
    return toJsonSafe(await this.svc.listRegularizations(context, { employeeId, status, from, to }));
  }

  @Post('regularizations')
  async createRegularization(
    @Tenant() context: TenantContext,
    @Body() body: { employeeId: string; date: string; status: any; workedMinutes: number; otMinutes?: number; reason: string },
  ): Promise<unknown> {
    requireRoles(context, 'hr.write');
    return toJsonSafe(await this.svc.createRegularization(context, body));
  }

  @Post('regularizations/:id/approve')
  async approveRegularization(
    @Tenant() context: TenantContext,
    @Param('id') id: string,
    @Body() body: { note?: string } = {},
  ): Promise<unknown> {
    requireRoles(context, 'hr.write');
    return toJsonSafe(await this.svc.approveRegularization(context, id, body?.note));
  }

  @Post('regularizations/:id/reject')
  async rejectRegularization(
    @Tenant() context: TenantContext,
    @Param('id') id: string,
    @Body() body: { note?: string } = {},
  ): Promise<unknown> {
    requireRoles(context, 'hr.write');
    return toJsonSafe(await this.svc.rejectRegularization(context, id, body?.note));
  }
}
