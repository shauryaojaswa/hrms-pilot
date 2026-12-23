/**
 * The bulk-upload module.
 *
 * It owns no table and no store: it reads a batch, resolves the names, and
 * hands each entry to the document vault. `DocumentsModule` exports the
 * service; the database and the idempotency service are global.
 */
import { Module } from '@nestjs/common';
import { DocumentsModule } from '../documents/documents.module.js';
import { DocumentBulkUploadController } from './document-bulk-upload.controller.js';
import { DocumentBulkUploadService } from './document-bulk-upload.service.js';

@Module({
  imports: [DocumentsModule],
  controllers: [DocumentBulkUploadController],
  providers: [DocumentBulkUploadService],
})
export class DocumentBulkUploadModule {}
