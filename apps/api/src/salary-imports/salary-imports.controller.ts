/**
 * The salary register, in two steps (O5).
 *
 *   POST /v1/salary-imports                preview (hr.write)
 *   GET  /v1/salary-imports/:id            read it back (hr.view)
 *   POST /v1/salary-imports/:id/commit     write it (hr.write, idempotent)
 *
 * The workbook is the raw `.xlsx` body (the same 20 MB raw parser the other
 * importers use), or JSON with a base64 `workbook` field. The effective date
 * travels in the query:
 *   ?validFrom=YYYY-MM-DD&sheet=<sheet name>&mappings=<url-encoded JSON>
 * `mappings` is the full object - { validFrom?, sheet? } - and wins over the
 * flat parameters when both are given. `validFrom` is REQUIRED: an effective
 * date is never invented.
 */
import {
  BadRequestException,
  Body,
  Controller,
  ForbiddenException,
  Get,
  Headers,
  Inject,
  Param,
  Post,
  Query,
  UseGuards,
} from '@nestjs/common';
import { toJsonSafe } from '../common/serialize.js';
import { IdempotencyService } from '../idempotency/idempotency.service.js';
import { TenantGuard, requireRoles } from '../tenancy/tenant.guard.js';
import { Tenant } from '../tenancy/tenant.decorator.js';
import type { TenantContext } from '../tenancy/tenant-context.js';
import { SalaryImportsService } from './salary-imports.service.js';

@Controller('v1/salary-imports')
@UseGuards(TenantGuard)
export class SalaryImportsController {
  constructor(
    @Inject(SalaryImportsService) private readonly imports: SalaryImportsService,
    @Inject(IdempotencyService) private readonly idem: IdempotencyService,
  ) {}

  @Post()
  async preview(
    @Tenant() context: TenantContext,
    @Body() body: unknown,
    @Query() query: Record<string, string | undefined>,
    @Headers('x-file-name') fileName?: string,
  ): Promise<unknown> {
    requireRoles(context, 'hr.write');
    requireUnrestricted(context);
    const workbook = workbookFrom(body);
    const mappings = mappingsFrom(query, body);
    return toJsonSafe(
      await this.imports.preview(context, workbook, {
        fileName: fileName ? fileName.slice(0, 200) : undefined,
        mappings,
      }),
    );
  }

  @Get(':id')
  async get(@Tenant() context: TenantContext, @Param('id') id: string): Promise<unknown> {
    requireRoles(context, 'hr.view');
    return toJsonSafe(await this.imports.get(context, id));
  }

  @Post(':id/commit')
  async commit(
    @Tenant() context: TenantContext,
    @Param('id') id: string,
    @Headers('idempotency-key') key?: string,
  ): Promise<unknown> {
    requireRoles(context, 'hr.write');
    requireUnrestricted(context);
    if (!key) return toJsonSafe(await this.imports.commit(context, id));
    const result = await this.idem.run(
      context.tenantId,
      key,
      IdempotencyService.hashRequest('POST', `/v1/salary-imports/${id}/commit`, {}),
      async () => ({ status: 201, body: await this.imports.commit(context, id) }),
      { route: 'POST /v1/salary-imports/:id/commit', actorId: context.userId },
    );
    return toJsonSafe(result.body);
  }
}

/** An import writes many employees' salaries at once: a narrowed scope cannot do it. */
function requireUnrestricted(context: TenantContext): void {
  if (context.employeeId || (Array.isArray(context.entityIds) && context.entityIds.length > 0)) {
    throw new ForbiddenException('the salary import requires an unrestricted scope');
  }
}

/** The workbook: the raw body, or JSON with a base64 `workbook` field. */
function workbookFrom(body: unknown): Buffer {
  if (Buffer.isBuffer(body)) return body;
  if (body !== null && typeof body === 'object') {
    const value =
      (body as { workbook?: unknown }).workbook ??
      (body as { workbookBase64?: unknown }).workbookBase64;
    if (typeof value === 'string' && value.length > 0) {
      try {
        return Buffer.from(value, 'base64');
      } catch {
        throw new BadRequestException('workbook is not valid base64');
      }
    }
  }
  throw new BadRequestException(
    'send the .xlsx workbook as the request body, or JSON with a base64 "workbook" field',
  );
}

/** `validFrom` / `sheet`, from the mappings JSON or the flat query. */
function mappingsFrom(
  query: Record<string, string | undefined>,
  body: unknown,
): Record<string, unknown> {
  let parsed: Record<string, unknown> = {};
  if (query.mappings) {
    let value: unknown;
    try {
      value = JSON.parse(query.mappings);
    } catch {
      throw new BadRequestException('mappings must be url-encoded JSON');
    }
    if (value === null || typeof value !== 'object' || Array.isArray(value)) {
      throw new BadRequestException('mappings must be an object');
    }
    parsed = { ...(value as Record<string, unknown>) };
  }
  if (parsed.validFrom === undefined && query.validFrom) parsed.validFrom = query.validFrom;
  if (parsed.sheet === undefined && query.sheet) parsed.sheet = query.sheet;
  if (
    parsed.validFrom === undefined &&
    body !== null &&
    typeof body === 'object' &&
    !Buffer.isBuffer(body) &&
    typeof (body as { validFrom?: unknown }).validFrom === 'string'
  ) {
    parsed.validFrom = (body as { validFrom: string }).validFrom;
  }
  return parsed;
}
