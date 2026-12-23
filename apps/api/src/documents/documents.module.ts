/**
 * The document vault module.
 *
 * The object store is built from the environment, and the environment is
 * read LAZILY: a deployment that cannot reach a bucket fails on the upload
 * that needs it, with a message that names the missing configuration, rather
 * than refusing to start and taking the whole API with it.
 */
import { Module } from '@nestjs/common';
import { VerificationModule } from '../verification/verification.module.js';
import {
  DOCUMENT_OBJECT_STORE,
  DOCUMENT_STORE_OPTIONS,
  S3DocumentObjectStore,
  type DocumentStoreOptions,
} from './document-storage.js';
import { DocumentsController, EmployeeDocumentsController } from './documents.controller.js';
import { DocumentsService } from './documents.service.js';
import { VIRUS_SCANNER, scannerFromEnv } from './virus-scan.js';

/** The store options, from the environment. */
export function documentStoreOptions(): DocumentStoreOptions {
  return {
    bucket: String(process.env.S3_BUCKET ?? process.env.S3_BUCKET_NAME ?? ''),
    region: process.env.AWS_REGION,
    kmsKeyId: process.env.S3_KMS_KEY_ID,
    endpoint: process.env.S3_ENDPOINT,
    forcePathStyle: process.env.S3_FORCE_PATH_STYLE === 'true',
  };
}

@Module({
  imports: [VerificationModule],
  controllers: [DocumentsController, EmployeeDocumentsController],
  providers: [
    DocumentsService,
    { provide: DOCUMENT_STORE_OPTIONS, useFactory: documentStoreOptions },
    { provide: DOCUMENT_OBJECT_STORE, useClass: S3DocumentObjectStore },
    { provide: VIRUS_SCANNER, useFactory: () => scannerFromEnv() },
  ],
  exports: [DocumentsService, VIRUS_SCANNER],
})
export class DocumentsModule {}
