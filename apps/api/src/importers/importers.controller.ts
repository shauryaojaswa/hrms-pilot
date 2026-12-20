import { BadRequestException, Body, Controller, Inject, Param, Post, UseGuards } from '@nestjs/common';
import { toJsonSafe } from '../common/serialize.js';
import { TenantGuard, requireRoles } from '../tenancy/tenant.guard.js';
import { Tenant } from '../tenancy/tenant.decorator.js';
import type { TenantContext } from '../tenancy/tenant-context.js';
import { ImportersService, type ImportSource } from '../importers/importers.service.js';

/**
 * POST /v1/importers/:source   (hr.write)
 *
 * Body: the file itself.
 *   • `text/csv` (or text/plain) - the CSV an incumbent's export produces;
 *   • the `.xlsx` content type - a real workbook, read as a workbook;
 *   • or JSON `{ "csv": "..." }`.
 * Sources: greytHR | keka | excel | xlsx.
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
    const payload = extractPayload(body);
    return toJsonSafe(await this.importers.import(context, source as ImportSource, payload));
  }
}

/**
 * The body of an import: a CSV, a workbook, or a JSON envelope.
 *
 * The workbook arrives as bytes (the API reads it as a raw body of the
 * spreadsheet content type); the CSV arrives as text.
 */
function extractPayload(body: unknown): string | Buffer {
  if (typeof body === 'string') return body;
  if (Buffer.isBuffer(body)) return body;
  if (body !== null && typeof body === 'object') {
    const value = (body as { csv?: unknown }).csv;
    if (typeof value === 'string') return value;
  }
  throw new BadRequestException(
    'send the file as a text/csv body, an .xlsx body, or JSON with a "csv" field',
  );
}
