/**
 * THE DOCUMENT VAULT - the admin surface (design §3.1).
 *
 * The employee-facing surface (`POST /v1/self/documents`) belongs to the self
 * principal (design §2.1): a route that carries no employee id at all,
 * because the subject comes from the caller's own binding. The routes here
 * are the ADMIN's view - a tenant's HR team putting a document on file and
 * reading it back - and they are tenant-scoped by row-level security.
 *
 * WHAT EVERY ROUTE HERE REFUSES
 *
 *   * a caller with no tenant context never reaches a handler (TenantGuard);
 *   * a caller without the role never reaches the handler (requireRoles);
 *   * a document of another tenant is not visible, not writable, and not
 *     downloadable - the database decides, not a WHERE clause;
 *   * a download is AUDITED, and it is served through the API rather than a
 *     presigned URL, because a presigned URL is a bearer token that escapes
 *     the audit trail (design §2.2).
 */
import {
  BadRequestException,
  Body,
  Controller,
  Get,
  Headers,
  Inject,
  Param,
  Patch,
  Post,
  Query,
  Res,
  UploadedFile,
  UseGuards,
  UseInterceptors,
} from '@nestjs/common';
import { FileInterceptor } from '@nestjs/platform-express';
import type { Response } from 'express';
import { toJsonSafe } from '../common/serialize.js';
import { IdempotencyService } from '../idempotency/idempotency.service.js';
import { isUuid } from '../common/validation.js';
import { TenantGuard, requireRoles } from '../tenancy/tenant.guard.js';
import { Tenant } from '../tenancy/tenant.decorator.js';
import type { TenantContext } from '../tenancy/tenant-context.js';
import { DocumentsService, MAX_UPLOAD_BYTES } from './documents.service.js';
import {
  missingReportPdf,
  missingReportTabularCsv,
  missingReportXlsx,
  type MissingReportFilters,
} from './missing-report.js';
import { PDF_CONTENT_TYPE, XLSX_CONTENT_TYPE } from '@hrms/tabular-export';
import { EMPLOYMENT_TYPES } from '../employees/employees.validation.js';

/**
 * The filters of the missing-document report, checked.
 *
 * A filter that is not a uuid, not an employment type or not a date is a 400 -
 * not an empty report, which would say "everybody is fine".
 */
function readMissingFilters(query: Record<string, string | undefined>): MissingReportFilters {
  const filters: MissingReportFilters = {};
  const uuid = (value: string | undefined, field: string): string | undefined => {
    if (value === undefined || value === '') return undefined;
    if (!isUuid(value)) throw new BadRequestException(`${field} must be a uuid`);
    return value;
  };
  const date = (value: string | undefined, field: string): string | undefined => {
    if (value === undefined || value === '') return undefined;
    if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) throw new BadRequestException(`${field} must be a YYYY-MM-DD date`);
    return value;
  };
  filters.locationId = uuid(query.locationId, 'locationId');
  filters.departmentId = uuid(query.departmentId, 'departmentId');
  filters.joinedFrom = date(query.joinedFrom, 'joinedFrom');
  filters.joinedTo = date(query.joinedTo, 'joinedTo');
  if (query.documentType !== undefined && query.documentType !== '') {
    filters.documentType = query.documentType.toUpperCase().slice(0, 64);
  }
  if (query.employmentType !== undefined && query.employmentType !== '') {
    const type = query.employmentType.toUpperCase();
    if (!(EMPLOYMENT_TYPES as readonly string[]).includes(type)) {
      throw new BadRequestException(`employmentType must be one of ${EMPLOYMENT_TYPES.join(', ')}`);
    }
    filters.employmentType = type;
  }
  return filters;
}

@Controller('v1/documents')
@UseGuards(TenantGuard)
export class DocumentsController {
  constructor(
    @Inject(DocumentsService) private readonly documents: DocumentsService,
    @Inject(IdempotencyService) private readonly idem: IdempotencyService,
  ) {}

  /** The document vocabulary of this company (nine standard plus its own). */
  @Get('types')
  async types(@Tenant() context: TenantContext, @Query('includeInactive') includeInactive?: string): Promise<unknown> {
    requireRoles(context, 'hr.view');
    return toJsonSafe(await this.documents.listTypes(context, includeInactive === 'true'));
  }

  @Post('types')
  async createType(
    @Tenant() context: TenantContext,
    @Body() body: unknown,
    @Headers('idempotency-key') key?: string,
  ): Promise<unknown> {
    requireRoles(context, 'hr.write');
    if (!key) return toJsonSafe(await this.documents.createType(context, body));
    const result = await this.idem.run(
      context.tenantId,
      key,
      IdempotencyService.hashRequest('POST', '/v1/documents/types', body),
      async () => ({ status: 201, body: await this.documents.createType(context, body) }),
      { route: 'POST /v1/documents/types', actorId: context.userId },
    );
    return toJsonSafe(result.body);
  }

  @Patch('types/:code')
  async updateType(
    @Tenant() context: TenantContext,
    @Param('code') code: string,
    @Body() body: unknown,
  ): Promise<unknown> {
    requireRoles(context, 'hr.write');
    return toJsonSafe(await this.documents.updateType(context, code, body));
  }

  /** The requirement catalogue: tenant data, not code. */
  @Get('requirements')
  async requirements(@Tenant() context: TenantContext): Promise<unknown> {
    requireRoles(context, 'hr.view');
    return toJsonSafe(await this.documents.listRequirements(context));
  }

  @Post('requirements')
  async setRequirement(
    @Tenant() context: TenantContext,
    @Body() body: unknown,
    @Headers('idempotency-key') key?: string,
  ): Promise<unknown> {
    requireRoles(context, 'hr.write');
    if (!key) return toJsonSafe(await this.documents.saveRequirement(context, body));
    const result = await this.idem.run(
      context.tenantId,
      key,
      IdempotencyService.hashRequest('POST', '/v1/documents/requirements', body),
      async () => ({ status: 201, body: await this.documents.saveRequirement(context, body) }),
      { route: 'POST /v1/documents/requirements', actorId: context.userId },
    );
    return toJsonSafe(result.body);
  }

  /**
   * Who has not submitted which document.
   *
   * Declared BEFORE `:id`, or 'missing' would be read as a document id.
   */
  @Get('missing')
  async missing(
    @Tenant() context: TenantContext,
    @Query() query: Record<string, string | undefined>,
  ): Promise<unknown> {
    requireRoles(context, 'hr.view');
    return toJsonSafe(await this.documents.missingReport(context, readMissingFilters(query)));
  }

  /** The same report as a CSV / XLSX / PDF, audited as a download. */
  @Get('missing.csv')
  async missingCsv(
    @Tenant() context: TenantContext,
    @Query() query: Record<string, string | undefined>,
    @Res() response: Response,
  ): Promise<void> {
    requireRoles(context, 'hr.view');
    const report = await this.documents.missingReport(context, readMissingFilters(query), true);
    response
      .status(200)
      .type('text/csv')
      .setHeader('content-disposition', 'attachment; filename="missing-documents.csv"')
      .send(missingReportTabularCsv(report));
  }

  @Get('missing.xlsx')
  async missingXlsx(
    @Tenant() context: TenantContext,
    @Query() query: Record<string, string | undefined>,
    @Res() response: Response,
  ): Promise<void> {
    requireRoles(context, 'hr.view');
    const report = await this.documents.missingReport(context, readMissingFilters(query), true);
    const body = await missingReportXlsx(report);
    response
      .status(200)
      .type(XLSX_CONTENT_TYPE)
      .setHeader('content-disposition', 'attachment; filename="missing-documents.xlsx"')
      .setHeader('x-content-type-options', 'nosniff')
      .send(body);
  }

  @Get('missing.pdf')
  async missingPdf(
    @Tenant() context: TenantContext,
    @Query() query: Record<string, string | undefined>,
    @Res() response: Response,
  ): Promise<void> {
    requireRoles(context, 'hr.view');
    const report = await this.documents.missingReport(context, readMissingFilters(query), true);
    const body = await missingReportPdf(report);
    response
      .status(200)
      .type(PDF_CONTENT_TYPE)
      .setHeader('content-disposition', 'attachment; filename="missing-documents.pdf"')
      .setHeader('x-content-type-options', 'nosniff')
      .send(body);
  }

  /** Every document of the tenant. */
  @Get()
  async list(
    @Tenant() context: TenantContext,
    @Query('employeeId') employeeId?: string,
  ): Promise<unknown> {
    requireRoles(context, 'hr.view');
    if (employeeId !== undefined && !isUuid(employeeId)) {
      throw new BadRequestException('employeeId must be a uuid');
    }
    return toJsonSafe(await this.documents.list(context, employeeId));
  }

  @Get(':id')
  async get(@Tenant() context: TenantContext, @Param('id') id: string): Promise<unknown> {
    requireRoles(context, 'hr.view');
    if (!isUuid(id)) throw new BadRequestException('id must be a uuid');
    return toJsonSafe(await this.documents.get(context, id));
  }

  /**
   * The bytes.
   *
   * `Content-Disposition: attachment`, `X-Content-Type-Options: nosniff` and
   * `Cache-Control: no-store` (design §2.2): a document is never rendered
   * inline, never sniffed by the browser and never cached. The verification
   * state travels with the answer in a header, the way the statutory
   * exports do it, so a downloaded file cannot be read as "verified".
   */
  @Get(':id/download')
  async download(
    @Tenant() context: TenantContext,
    @Param('id') id: string,
    @Res() response: Response,
  ): Promise<void> {
    requireRoles(context, 'hr.view');
    if (!isUuid(id)) throw new BadRequestException('id must be a uuid');
    const file = await this.documents.download(context, id);
    response
      .status(200)
      .type(file.contentType)
      .setHeader('content-disposition', `attachment; filename="${file.fileName.replace(/"/g, '')}"`)
      .setHeader('x-content-type-options', 'nosniff')
      .setHeader('cache-control', 'no-store')
      .setHeader('x-hrms-verification', file.verificationStatus ?? 'NOT_VERIFIED')
      .send(file.body);
  }

  /**
   * Ask the verifier about a document.
   *
   * The only adapter verifies nothing, so this answers "not verified, no
   * verification service is configured" and writes nothing to the document's
   * verification status. It is here so that the seam is wired and the answer
   * is visible, not to make a claim.
   */
  @Post(':id/verification')
  async verify(@Tenant() context: TenantContext, @Param('id') id: string): Promise<unknown> {
    requireRoles(context, 'hr.write');
    if (!isUuid(id)) throw new BadRequestException('id must be a uuid');
    return toJsonSafe(await this.documents.requestVerification(context, id));
  }

  @Post(':id/withdraw')
  async withdraw(
    @Tenant() context: TenantContext,
    @Param('id') id: string,
    @Body() body: unknown,
  ): Promise<unknown> {
    requireRoles(context, 'hr.write');
    if (!isUuid(id)) throw new BadRequestException('id must be a uuid');
    const reason =
      body && typeof body === 'object' && typeof (body as { reason?: unknown }).reason === 'string'
        ? (body as { reason: string }).reason
        : undefined;
    return toJsonSafe(await this.documents.withdraw(context, id, reason));
  }
}

/**
 * The employee's own documents (design §3.1).
 *
 * The route lives under the employee because the ADMIN's view is "one
 * employee's onboarding". The employee's own view is the self surface, which
 * carries no employee id at all.
 *
 * The CHECKLIST and the three gates are NOT here: they live in the
 * onboarding module (design §3.7), because the third gate - "may payroll
 * proceed" - also depends on the audited admin override, and a gate that
 * lived in two places would be a gate that could be answered two ways.
 */
@Controller('v1/employees')
@UseGuards(TenantGuard)
export class EmployeeDocumentsController {
  constructor(@Inject(DocumentsService) private readonly documents: DocumentsService) {}

  /**
   * The documents of one employee.
   *
   * When the caller IS that employee, the transaction names the employee and
   * the database narrows the rows - the query itself does not filter by
   * employee, so the boundary is the policy's and not the service's.
   *
   * `selfEmployeeId` is the self principal's field (design §2.1) and is the
   * one that matters on the self surface; the binding is the same fact in
   * development, where the self surface does not exist yet.
   */
  @Get(':id/documents')
  async list(@Tenant() context: TenantContext, @Param('id') id: string): Promise<unknown> {
    if (!isUuid(id)) throw new BadRequestException('id must be a uuid');
    if (context.selfEmployeeId === id || context.employeeId === id) {
      return toJsonSafe(await this.documents.listForSelf(context, id));
    }
    requireRoles(context, 'hr.view');
    return toJsonSafe(await this.documents.list(context, id));
  }

  /**
   * Put a document on file, on behalf of an employee.
   *
   * Multipart: the file in the `file` part, the document type in
   * `documentType`, and - for an Aadhaar or a PAN - the number in
   * `identifier` and the consent reference in `consentId`.
   *
   * The number is used for the masked display form and the keyed match key
   * and then discarded; it is never stored in the clear (design §5(b)).
   */
  @Post(':id/documents')
  @UseInterceptors(FileInterceptor('file'))
  async upload(
    @Tenant() context: TenantContext,
    @Param('id') id: string,
    @UploadedFile() file?: { buffer: Buffer; originalname?: string; mimetype?: string },
    @Body() body?: Record<string, unknown>,
  ): Promise<unknown> {
    requireRoles(context, 'hr.write');
    if (!isUuid(id)) throw new BadRequestException('id must be a uuid');
    if (!file?.buffer) throw new BadRequestException('the file part is missing');
    if (file.buffer.byteLength > MAX_UPLOAD_BYTES) {
      throw new BadRequestException(
        `the file is larger than the ${Math.floor(MAX_UPLOAD_BYTES / (1024 * 1024))} MB limit`,
      );
    }
    return toJsonSafe(
      await this.documents.upload(context, id, {
        body: file.buffer,
        fileName: file.originalname ?? 'document',
        contentType: file.mimetype,
        documentType: String(body?.documentType ?? ''),
        identifier: typeof body?.identifier === 'string' ? body.identifier : null,
        consentId: typeof body?.consentId === 'string' ? body.consentId : null,
      }),
    );
  }
}
