/**
 * `POST /v1/documents/bulk-upload` - many documents in one request.
 *
 * The request is either ONE zip (multipart `file`, or a raw
 * `application/zip` body) or MANY files in one multipart request. Every entry
 * is named `<employee_code>__<document_type>.<ext>`; the service resolves the
 * names against this tenant and hands each accepted entry to the vault.
 *
 * The route is guarded like the rest of the admin document surface: a tenant
 * context (TenantGuard) and `hr.write`. An `Idempotency-Key` is honoured, so a
 * retried batch replays its answer instead of uploading twice - the key wraps
 * the whole batch, and a replay writes no documents and no audit row.
 */
import {
  BadRequestException,
  Controller,
  Headers,
  Inject,
  Post,
  Req,
  UploadedFiles,
  UseGuards,
  UseInterceptors,
} from '@nestjs/common';
import { AnyFilesInterceptor } from '@nestjs/platform-express';
import { createHash } from 'node:crypto';
import type { Request } from 'express';
import { IdempotencyService } from '../idempotency/idempotency.service.js';
import { TenantGuard, requireRoles } from '../tenancy/tenant.guard.js';
import { Tenant } from '../tenancy/tenant.decorator.js';
import type { TenantContext } from '../tenancy/tenant-context.js';
import { DocumentBulkUploadService } from './document-bulk-upload.service.js';
import {
  MAX_BULK_ENTRY_BYTES,
  MAX_BULK_FILES,
  entriesFromFiles,
  entriesFromRawZip,
  readRawZipBody,
  type BulkUploadEntry,
  type UploadedFileLike,
} from './bulk-upload-files.js';

@Controller('v1/documents')
@UseGuards(TenantGuard)
export class DocumentBulkUploadController {
  constructor(
    @Inject(DocumentBulkUploadService) private readonly bulk: DocumentBulkUploadService,
    @Inject(IdempotencyService) private readonly idem: IdempotencyService,
  ) {}

  @Post('bulk-upload')
  @UseInterceptors(
    AnyFilesInterceptor({ limits: { files: MAX_BULK_FILES, fileSize: MAX_BULK_ENTRY_BYTES } }),
  )
  async bulkUpload(
    @Tenant() context: TenantContext,
    @UploadedFiles() files: UploadedFileLike[] | undefined,
    @Req() request: Request,
    @Headers('idempotency-key') key?: string,
  ): Promise<unknown> {
    requireRoles(context, 'hr.write');

    const entries =
      files && files.length > 0
        ? entriesFromFiles(files)
        : entriesFromRawZip(await readRawZipBody(request));
    if (entries.length === 0) throw new BadRequestException('the batch has no files');
    if (entries.length > MAX_BULK_FILES) {
      throw new BadRequestException(`a batch holds at most ${MAX_BULK_FILES} files`);
    }

    if (!key) return await this.bulk.process(context, entries);

    const result = await this.idem.run(
      context.tenantId,
      key,
      IdempotencyService.hashRequest('POST', '/v1/documents/bulk-upload', fingerprint(entries)),
      async () => ({ status: 201, body: await this.bulk.process(context, entries) }),
      { route: 'POST /v1/documents/bulk-upload', actorId: context.userId },
    );
    return result.body;
  }
}

/**
 * What the idempotency key identifies: the entries' names, sizes and digests.
 *
 * Never the raw bytes: a hash is enough to tell one batch from another, and
 * the key's row should not hold a document.
 */
function fingerprint(entries: BulkUploadEntry[]): unknown {
  return entries.map((entry) => ({
    fileName: entry.fileName,
    contentType: entry.contentType ?? null,
    size: entry.body?.byteLength ?? 0,
    sha256: entry.body ? createHash('sha256').update(entry.body).digest('hex') : null,
    rejectedReason: entry.rejectedReason ?? null,
  }));
}
