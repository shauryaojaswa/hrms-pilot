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
  Res,
  UseGuards,
} from '@nestjs/common';
import type { Response } from 'express';
import { toJsonSafe } from '../common/serialize.js';
import { IdempotencyService } from '../idempotency/idempotency.service.js';
import { TenantGuard, requireRoles } from '../tenancy/tenant.guard.js';
import { Tenant } from '../tenancy/tenant.decorator.js';
import type { TenantContext } from '../tenancy/tenant-context.js';
import { EmployeeImportsService, IMPORT_XLSX_CONTENT_TYPE } from './employee-imports.service.js';

/**
 * The onboarding workbook, in two steps.
 *
 *   POST /v1/employee-imports                  preview (hr.write)
 *   GET  /v1/employee-imports/mappings         saved header mappings (hr.view)
 *   POST /v1/employee-imports/mappings         save one (hr.write, idempotent)
 *   GET  /v1/employee-imports/:id              read it back (hr.view)
 *   POST /v1/employee-imports/:id/commit       write it (hr.write, idempotent)
 *   GET  /v1/employee-imports/:id/rows.xlsx    every row and its outcome
 *   GET  /v1/employee-imports/:id/rejected.xlsx the rows a person must look at
 *
 * The literal `mappings` routes are declared BEFORE `:id`, because Nest
 * matches in declaration order and `mappings` is a valid `:id` otherwise.
 *
 * The workbook is the raw `.xlsx` body (the same 20 MB raw parser the flat
 * importer uses). The per-sheet choices travel in the query:
 *   ?locationId=<uuid>&employmentType=REGULAR&mappings=<url-encoded JSON>
 * `mappings` is the full object - { locationId?, employmentType?, bySheet? } -
 * and wins over the flat parameters when both are given. A saved mapping for
 * the sheet's header fingerprint is applied when the request does not say
 * otherwise (explicit request > saved mapping > parser default).
 */
@Controller('v1/employee-imports')
@UseGuards(TenantGuard)
export class EmployeeImportsController {
  constructor(
    @Inject(EmployeeImportsService) private readonly imports: EmployeeImportsService,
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
    const mappings = mappingsFrom(query);
    return toJsonSafe(
      await this.imports.preview(context, workbook, {
        fileName: fileName ? fileName.slice(0, 200) : undefined,
        mappings,
      }),
    );
  }

  @Get('mappings')
  async listMappings(@Tenant() context: TenantContext): Promise<unknown> {
    requireRoles(context, 'hr.view');
    return toJsonSafe(await this.imports.listMappings(context));
  }

  /**
   * Save (or replace) the mapping for one sheet layout.
   *
   * A saved mapping is configuration, not an employee import, so it needs
   * hr.write but not the unrestricted scope an import does.
   */
  @Post('mappings')
  async saveMapping(
    @Tenant() context: TenantContext,
    @Body() body: unknown,
    @Headers('idempotency-key') key?: string,
  ): Promise<unknown> {
    requireRoles(context, 'hr.write');
    if (!key) return toJsonSafe(await this.imports.saveMapping(context, body));
    const result = await this.idem.run(
      context.tenantId,
      key,
      IdempotencyService.hashRequest('POST', '/v1/employee-imports/mappings', body),
      async () => ({ status: 201, body: await this.imports.saveMapping(context, body) }),
      { route: 'POST /v1/employee-imports/mappings', actorId: context.userId },
    );
    return toJsonSafe(result.body);
  }

  /**
   * The Employee Master 22-column template (.xlsx) and direct .xlsx import
   * for `/employees/import`. Declared BEFORE `@Get(':id')` so `master-template`
   * is never treated as an import id.
   */
  @Get('master-template')
  async masterTemplate(
    @Tenant() context: TenantContext,
    @Query('requiredFields') requiredFields: string | undefined,
    @Res() response: Response,
  ): Promise<void> {
    requireRoles(context, 'hr.view');
    const file = await this.imports.masterTemplateWorkbook(requiredFields);
    sendWorkbook(response, file);
  }

  @Post('master-xlsx')
  async importMasterXlsx(
    @Tenant() context: TenantContext,
    @Body() body: unknown,
    @Query('requiredFields') requiredFields: string | undefined,
    @Query('locationId') locationId: string | undefined,
  ): Promise<unknown> {
    requireRoles(context, 'hr.write');
    requireUnrestricted(context);
    const workbook = workbookFrom(body);
    return toJsonSafe(
      await this.imports.importMasterWorkbook(context, workbook, { requiredFields, locationId }),
    );
  }

  @Post('master-xlsx/undo')
  async undoMasterXlsx(
    @Tenant() context: TenantContext,
    @Body() body: unknown,
  ): Promise<unknown> {
    requireRoles(context, 'hr.write');
    requireUnrestricted(context);
    return toJsonSafe(await this.imports.undoMasterImportBatch(context, body));
  }

  @Post('master-xlsx/clear-list')
  async clearMasterXlsxList(
    @Tenant() context: TenantContext,
    @Body() body: unknown,
  ): Promise<unknown> {
    requireRoles(context, 'hr.write');
    requireUnrestricted(context);
    return toJsonSafe(await this.imports.clearEmployeeList(context, body));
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
      IdempotencyService.hashRequest('POST', `/v1/employee-imports/${id}/commit`, {}),
      async () => ({ status: 201, body: await this.imports.commit(context, id) }),
      { route: 'POST /v1/employee-imports/:id/commit', actorId: context.userId },
    );
    return toJsonSafe(result.body);
  }

  @Post(':id/resolve')
  async resolve(
    @Tenant() context: TenantContext,
    @Param('id') id: string,
    @Body() body: unknown,
    @Headers('idempotency-key') key?: string,
  ): Promise<unknown> {
    requireRoles(context, 'hr.write');
    requireUnrestricted(context);
    if (!key) return toJsonSafe(await this.imports.resolveDecisions(context, id, body));
    const result = await this.idem.run(
      context.tenantId,
      key,
      IdempotencyService.hashRequest('POST', `/v1/employee-imports/${id}/resolve`, body),
      async () => ({ status: 201, body: await this.imports.resolveDecisions(context, id, body) }),
      { route: 'POST /v1/employee-imports/:id/resolve', actorId: context.userId },
    );
    return toJsonSafe(result.body);
  }

  @Get(':id/rows.xlsx')
  async rows(
    @Tenant() context: TenantContext,
    @Param('id') id: string,
    @Res() res: Response,
  ): Promise<void> {
    requireRoles(context, 'hr.view');
    const file = await this.imports.exportRows(context, id);
    sendWorkbook(res, file);
  }

  @Get(':id/rejected.xlsx')
  async rejected(
    @Tenant() context: TenantContext,
    @Param('id') id: string,
    @Res() res: Response,
  ): Promise<void> {
    requireRoles(context, 'hr.view');
    const file = await this.imports.exportRejected(context, id);
    sendWorkbook(res, file);
  }
}

/** An import writes many employees at once: a narrowed scope cannot do it. */
function requireUnrestricted(context: TenantContext): void {
  if (context.employeeId || (Array.isArray(context.entityIds) && context.entityIds.length > 0)) {
    throw new ForbiddenException('the employee import requires an unrestricted scope');
  }
}

function sendWorkbook(res: Response, file: { filename: string; content: Buffer }): void {
  res
    .status(200)
    .setHeader('content-type', IMPORT_XLSX_CONTENT_TYPE)
    .setHeader('content-disposition', `attachment; filename="${file.filename}"`)
    .send(file.content);
}

/** The workbook: the raw body, or JSON with a base64 `workbook` field. */
function workbookFrom(body: unknown): Buffer {
  if (Buffer.isBuffer(body)) return body;
  if (body !== null && typeof body === 'object') {
    const value = (body as { workbook?: unknown; workbookBase64?: unknown }).workbook ??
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

function mappingsFrom(query: Record<string, string | undefined>): unknown {
  if (query.mappings) {
    try {
      return JSON.parse(query.mappings);
    } catch {
      throw new BadRequestException('mappings must be url-encoded JSON');
    }
  }
  const mappings: Record<string, unknown> = {};
  if (query.locationId) mappings.locationId = query.locationId;
  if (query.employmentType) mappings.employmentType = query.employmentType;
  return mappings;
}
