import { BadRequestException, Body, Controller, Delete, Get, Headers, Inject, Param, Post, Query, UploadedFile, UseGuards, UseInterceptors } from '@nestjs/common';
import { FileInterceptor } from '@nestjs/platform-express';
import { toJsonSafe } from '../common/serialize.js';
import { IdempotencyService } from '../idempotency/idempotency.service.js';
import { TenantGuard, requireRoles } from '../tenancy/tenant.guard.js';
import { Tenant } from '../tenancy/tenant.decorator.js';
import type { TenantContext } from '../tenancy/tenant-context.js';
import { OneTimeEntriesService } from './one-time-entries.service.js';

/**
 * One-time entries: a bonus, an arrear, a recovery - money outside the salary
 * version.
 *
 *   GET    /v1/payroll/one-time-entries?periodId=&employeeId=   (payroll.view)
 *   POST   /v1/payroll/one-time-entries                          (payroll.run)
 *   DELETE /v1/payroll/one-time-entries/:id                      (payroll.run)
 *
 * Writing needs the payroll-run role: an entry changes what a run pays. A
 * delete is refused once a run exists for the period.
 */
@Controller('v1/payroll/one-time-entries')
@UseGuards(TenantGuard)
export class OneTimeEntriesController {
  constructor(
    @Inject(OneTimeEntriesService) private readonly entries: OneTimeEntriesService,
    @Inject(IdempotencyService) private readonly idem: IdempotencyService,
  ) {}

  @Get()
  async list(
    @Tenant() context: TenantContext,
    @Query('periodId') periodId?: string,
    @Query('employeeId') employeeId?: string,
  ): Promise<unknown> {
    requireRoles(context, 'payroll.view');
    const items = await this.entries.list(context, { periodId, employeeId });
    return toJsonSafe({ items, total: items.length });
  }

  @Post()
  async create(
    @Tenant() context: TenantContext,
    @Body() body: unknown,
    @Headers('idempotency-key') key?: string,
  ): Promise<unknown> {
    requireRoles(context, 'payroll.run');
    if (!key) return toJsonSafe(await this.entries.create(context, body ?? {}));
    const result = await this.idem.run(
      context.tenantId,
      key,
      IdempotencyService.hashRequest('POST', '/v1/payroll/one-time-entries', body),
      async () => ({ status: 201, body: await this.entries.create(context, body ?? {}) }),
      { route: 'POST /v1/payroll/one-time-entries', actorId: context.userId },
    );
    return toJsonSafe(result.body);
  }

  /**
   * Upload from an `.xlsx` sheet. Defaults to PREVIEW (`?commit=true` commits).
   * `periodId` (or `periodStart` + `periodEnd`) names an existing period;
   * rows match employees by code only and re-committing the same file creates
   * nothing a second time. Optional `defaultKind` (`EARNING`|`DEDUCTION`) for
   * long sheets, and `defaultWageCharacter` for one-time earnings.
   */
  @Post('import')
  @UseInterceptors(FileInterceptor('file', { limits: { fileSize: 5 * 1024 * 1024 } }))
  async importSheet(
    @Tenant() context: TenantContext,
    @UploadedFile() file?: { buffer?: Buffer },
    @Body() body?: unknown,
    @Query('periodId') periodId?: string,
    @Query('periodStart') periodStart?: string,
    @Query('periodEnd') periodEnd?: string,
    @Query('commit') commit?: string,
    @Query('preview') preview?: string,
    @Query('sheet') sheet?: string,
    @Query('defaultKind') defaultKind?: string,
    @Query('defaultWageCharacter') defaultWageCharacter?: string,
  ): Promise<unknown> {
    const committing = commit === 'true' || (commit !== 'false' && preview === 'false');
    requireRoles(context, committing ? 'payroll.run' : 'payroll.view');
    let workbook: Buffer | null = null;
    if (file?.buffer && file.buffer.length > 0) workbook = file.buffer;
    else if (Buffer.isBuffer(body) && body.length > 0) workbook = body;
    else if (body && typeof body === 'object' && typeof (body as any).workbook === 'string') {
      workbook = Buffer.from((body as any).workbook, 'base64');
    }
    if (!workbook) {
      throw new BadRequestException('an .xlsx workbook is required (multipart "file", raw body or { workbook: base64 })');
    }
    if (defaultKind !== undefined && defaultKind !== 'EARNING' && defaultKind !== 'DEDUCTION') {
      throw new BadRequestException('defaultKind must be EARNING or DEDUCTION');
    }
    return toJsonSafe(
      await this.entries.importEntries(context, workbook, {
        periodId,
        periodStart,
        periodEnd,
        commit: committing,
        sheet,
        defaultKind: defaultKind as 'EARNING' | 'DEDUCTION' | undefined,
        defaultWageCharacter,
      }),
    );
  }

  @Delete(':id')
  async remove(@Tenant() context: TenantContext, @Param('id') id: string): Promise<unknown> {
    requireRoles(context, 'payroll.run');
    return toJsonSafe(await this.entries.remove(context, id));
  }
}
