import { Body, Controller, Get, Headers, Inject, Param, Post, Query, UseGuards, UseInterceptors, UploadedFile } from '@nestjs/common';
import { IdempotencyService } from '../idempotency/idempotency.service.js';
import { FileInterceptor } from '@nestjs/platform-express';
import { toJsonSafe } from '../common/serialize.js';
import { TenantGuard, requireRoles } from '../tenancy/tenant.guard.js';
import { Tenant } from '../tenancy/tenant.decorator.js';
import type { TenantContext } from '../tenancy/tenant-context.js';
import { AttendanceService } from './attendance.service.js';

@Controller('v1/attendance')
@UseGuards(TenantGuard)
export class AttendanceController {
  constructor(
    @Inject(AttendanceService) private readonly svc: AttendanceService,
    @Inject(IdempotencyService) private readonly idem: IdempotencyService,
  ) {}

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
    @Headers('idempotency-key') key?: string,
  ): Promise<unknown> {
    requireRoles(context, 'hr.write');
    const days = body?.days ?? [];
    if (!key) return toJsonSafe(await this.svc.upsertDays(context, days));
    const r = await this.idem.run(context.tenantId, key, IdempotencyService.hashRequest('POST', '/v1/attendance/days', { days }), async () => ({ status: 201, body: await this.svc.upsertDays(context, days) }), { route: 'POST /v1/attendance/days', actorId: context.userId });
    return toJsonSafe(r.body);
  }

  @Post('import')
  @UseInterceptors(FileInterceptor('file'))
  async importCsv(
    @Tenant() context: TenantContext,
    @UploadedFile() file?: { buffer: Buffer },
    @Body() body?: any,
    @Headers('idempotency-key') key?: string,
  ): Promise<unknown> {
    requireRoles(context, 'hr.write');
    let csv = '';
    if (file?.buffer) csv = file.buffer.toString('utf8');
    else if (typeof body === 'string') csv = body;
    else if (body?.csv) csv = String(body.csv);
    else if (body) {
      try { csv = JSON.stringify(body); } catch { csv = String(body); }
    }
    if (!key) return toJsonSafe(await this.svc.importCsv(context, csv));
    const r = await this.idem.run(context.tenantId, key, IdempotencyService.hashRequest('POST', '/v1/attendance/import', { csv }), async () => ({ status: 201, body: await this.svc.importCsv(context, csv) }), { route: 'POST /v1/attendance/import', actorId: context.userId });
    return toJsonSafe(r.body);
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
    @Headers('idempotency-key') key?: string,
  ): Promise<unknown> {
    requireRoles(context, 'hr.write');
    if (!key) return toJsonSafe(await this.svc.lockPeriod(context, body.periodStart, body.periodEnd));
    const r = await this.idem.run(context.tenantId, key, IdempotencyService.hashRequest('POST', '/v1/attendance/lock', body), async () => ({ status: 201, body: await this.svc.lockPeriod(context, body.periodStart, body.periodEnd) }), { route: 'POST /v1/attendance/lock', actorId: context.userId });
    return toJsonSafe(r.body);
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
    @Headers('idempotency-key') key?: string,
  ): Promise<unknown> {
    requireRoles(context, 'hr.write');
    if (!key) return toJsonSafe(await this.svc.createRegularization(context, body));
    const r = await this.idem.run(context.tenantId, key, IdempotencyService.hashRequest('POST', '/v1/attendance/regularizations', body), async () => ({ status: 201, body: await this.svc.createRegularization(context, body) }), { route: 'POST /v1/attendance/regularizations', actorId: context.userId });
    return toJsonSafe(r.body);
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
