/**
 * THE LETTERS MODULE.
 *
 * The object store is built from the environment, and the environment is
 * read LAZILY: a deployment that cannot reach a bucket fails on the upload
 * that needs it, with a message that names the missing configuration, rather
 * than refusing to start and taking the whole API with it.
 */
import { Module } from '@nestjs/common';
import { EsignModule } from './esign/esign.module.js';
import {
  LETTER_OBJECT_STORE,
  LETTER_STORE_OPTIONS,
  S3LetterObjectStore,
  type LetterStoreOptions,
} from './letter-storage.js';
import { LettersController } from './letters.controller.js';
import { LettersService } from './letters.service.js';

/** The store options, from the environment. */
export function letterStoreOptions(): LetterStoreOptions {
  return {
    bucket: String(process.env.S3_BUCKET ?? process.env.S3_BUCKET_NAME ?? ''),
    region: process.env.AWS_REGION,
    kmsKeyId: process.env.S3_KMS_KEY_ID,
    endpoint: process.env.S3_ENDPOINT,
    forcePathStyle: process.env.S3_FORCE_PATH_STYLE === 'true',
  };
}

@Module({
  imports: [EsignModule],
  controllers: [LettersController],
  providers: [
    LettersService,
    { provide: LETTER_STORE_OPTIONS, useFactory: letterStoreOptions },
    { provide: LETTER_OBJECT_STORE, useClass: S3LetterObjectStore },
  ],
  exports: [LettersService],
})
export class LettersModule {}
