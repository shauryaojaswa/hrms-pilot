/**
 * THE EMPLOYEE'S OWN DOCUMENTS (design §3.1).
 *
 *   GET  /v1/self/documents   the documents the caller has on file
 *   POST /v1/self/documents   put one of the caller's own documents on file
 *
 * NO EMPLOYEE ID, ANYWHERE
 *
 * Not in the path, not in the body, not in a query string. The employee is
 * the one the session resolves to, and the self principal guard has already
 * proved that the binding names an employee of this tenant (design §2.1).
 * There is nothing to compare, and therefore nothing to forget: a caller
 * who sends an `employeeId` in the body changes nothing at all, because
 * nothing reads one.
 *
 * THE SAME UPLOAD, THE SAME RULES
 *
 * The route calls the vault's own `DocumentsService.upload` - the one path
 * that writes a document, with the same magic-byte check, the same size
 * cap, the same content-type allowlist, the same consent rule for an
 * Aadhaar or a PAN, the same supersede-not-overwrite behaviour and the same
 * audit row. There is no second upload path to keep in step with this one.
 *
 * The one difference is the TRANSACTION: on the self surface it is the
 * self transaction (`withSelf`), so the row-level-security policy narrows
 * the write to that employee. A self request therefore cannot write a
 * document for a colleague - the database refuses the row, not the service.
 */
import {
  BadRequestException,
  Body,
  Controller,
  ForbiddenException,
  Get,
  Inject,
  Post,
  UploadedFile,
  UseGuards,
  UseInterceptors,
} from '@nestjs/common';
import { FileInterceptor } from '@nestjs/platform-express';
import { toJsonSafe } from '../common/serialize.js';
import { TenantGuard } from '../tenancy/tenant.guard.js';
import { Tenant } from '../tenancy/tenant.decorator.js';
import type { TenantContext } from '../tenancy/tenant-context.js';
import { DocumentsService, MAX_UPLOAD_BYTES } from '../documents/documents.service.js';
import { ReadinessService } from '../employee-onboarding/readiness.service.js';
import { SelfPrincipalGuard } from './self-principal.guard.js';

@Controller('v1/self/documents')
@UseGuards(TenantGuard, SelfPrincipalGuard)
export class SelfDocumentsController {
  constructor(
    @Inject(DocumentsService) private readonly documents: DocumentsService,
    @Inject(ReadinessService) private readonly readiness: ReadinessService,
  ) {}

  /**
   * The caller's own documents, and the three gates that go with them.
   *
   * The same answers the administrator sees for this employee, computed the
   * same way: what is on file, what a provider has confirmed (nothing has,
   * because no provider is configured), and whether payroll may proceed.
   * The employee sees the same three words, so nobody has to be told a
   * different story depending on who is looking.
   */
  @Get()
  async list(@Tenant() context: TenantContext): Promise<unknown> {
    const employeeId = this.employee(context);
    // Two reads, one after the other: each opens its own transaction, and
    // two transactions at once on one request is two connections for one
    // screen.
    const documents = await this.documents.listForSelf(context, employeeId);
    const checklist = await this.readiness.checklist(context, employeeId, 'EMPLOYEE');
    return toJsonSafe({
      items: documents.items,
      requirements: checklist.requirements,
      gates: checklist.gates,
      override: checklist.override,
    });
  }

  /**
   * Put one of the caller's own documents on file.
   *
   * Multipart: the file in the `file` part and the document type in
   * `documentType`. For an Aadhaar or a PAN, the number goes in `identifier`
   * and the consent reference in `consentId` - the number is used for the
   * masked display form and the keyed match key and then discarded, and it
   * is never stored in the clear (design §5(b)).
   */
  @Post()
  @UseInterceptors(FileInterceptor('file'))
  async upload(
    @Tenant() context: TenantContext,
    @UploadedFile() file?: { buffer: Buffer; originalname?: string; mimetype?: string },
    @Body() body?: Record<string, unknown>,
  ): Promise<unknown> {
    const employeeId = this.employee(context);
    if (!file?.buffer) throw new BadRequestException('the file part is missing');
    if (file.buffer.byteLength > MAX_UPLOAD_BYTES) {
      throw new BadRequestException(
        `the file is larger than the ${Math.floor(MAX_UPLOAD_BYTES / (1024 * 1024))} MB limit`,
      );
    }
    return toJsonSafe(
      await this.documents.upload(
        context,
        employeeId,
        {
          body: file.buffer,
          fileName: file.originalname ?? 'document',
          contentType: file.mimetype,
          documentType: String(body?.documentType ?? ''),
          identifier: typeof body?.identifier === 'string' ? body.identifier : null,
          consentId: typeof body?.consentId === 'string' ? body.consentId : null,
        },
        // The self transaction: the policy narrows the write to this employee.
        'EMPLOYEE',
      ),
    );
  }

  /**
   * The employee this request acts as.
   *
   * The guard has already resolved and proved it; this is the assertion
   * that a handler can never be reached with an unresolved principal.
   */
  private employee(context: TenantContext): string {
    const employeeId = context.selfEmployeeId;
    if (!employeeId) {
      throw new ForbiddenException('this session is not bound to an employee of this tenant');
    }
    return employeeId;
  }
}
