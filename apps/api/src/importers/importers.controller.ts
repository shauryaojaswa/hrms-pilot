import { BadRequestException, Body, Controller, Inject, Param, Post, UseGuards } from '@nestjs/common';
import { toJsonSafe } from '../common/serialize.js';
import { TenantGuard, requireRoles } from '../tenancy/tenant.guard.js';
import { Tenant } from '../tenancy/tenant.decorator.js';
import type { TenantContext } from '../tenancy/tenant-context.js';
import { ImportersService, type ImportSource } from './importers.service.js';

/**
 * POST /v1/importers/:source   (hr.write)
 *
 * Body: the CSV as `text/csv`, or JSON `{ "csv": "..." }`.
 * Sources: greytHR | keka | excel.
 *
 * Idempotent: re-importing the same file reports what was already present and
 * writes nothing twice, so a retry is always safe.
 */
@Controller('v1/importers')
@UseGuards(TenantGuard)
export class ImportersController {
  constructor(@Inject(ImportersService) private readonly importers: ImportersService) {}

  @Post(':source')
  async import(
    @Tenant() context: TenantContext,
    @Param('source') source: string,
    @Body() body: unknown,
  ): Promise<unknown> {
    requireRoles(context, 'hr.write');
    const csv = extractCsv(body);
    return toJsonSafe(await this.importers.import(context, source as ImportSource, csv));
  }
}

function extractCsv(body: unknown): string {
  if (typeof body === 'string') return body;
  if (body !== null && typeof body === 'object') {
    const value = (body as { csv?: unknown }).csv;
    if (typeof value === 'string') return value;
  }
  throw new BadRequestException(
    'send the CSV as a text/csv body, or as JSON with a "csv" field',
  );
}
