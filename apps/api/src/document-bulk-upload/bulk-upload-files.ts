/**
 * Turning a bulk-upload request into entries.
 *
 * A batch arrives in one of two shapes:
 *
 *   * ONE zip - as the multipart field `file`, or as a raw
 *     `application/zip` body - whose entries are named
 *     `<employee_code>__<document_type>.<ext>`;
 *   * MANY files in one multipart request (`files`, or any repeated field
 *     name), each named the same way.
 *
 * This module only turns bytes into entries. It decides nothing about
 * employees, document types or whether an entry is a real PDF: those checks
 * belong to the service and to the vault's own `upload()`, and nothing here
 * bypasses them.
 *
 * THE ZIP IS NOT TRUSTED
 *
 * A zip is a program for making memory disappear: a 10 MB archive can declare
 * gigabytes. The filter runs before each entry is inflated, so an entry that
 * would expand past the per-entry limit is never decompressed, and the sum of
 * the declared sizes is bounded before the whole archive is buffered. The
 * real sizes are checked once more afterwards, because the declared ones are
 * written by whoever built the archive.
 */
import { BadRequestException, PayloadTooLargeException } from '@nestjs/common';
import { unzipSync } from 'fflate';
import type { Request } from 'express';

/** The most files one batch may hold. */
export const MAX_BULK_FILES = 500;

/** The largest one entry may be - the vault's own limit. */
export const MAX_BULK_ENTRY_BYTES = 10 * 1024 * 1024;

/** The most a zip may expand to in one batch. */
export const MAX_BULK_ZIP_UNCOMPRESSED_BYTES = 100 * 1024 * 1024;

/** The most a raw zip body may be before it is even read. */
const MAX_RAW_ZIP_BYTES = 100 * 1024 * 1024;

/** A multipart file part, as multer hands it over. */
export interface UploadedFileLike {
  buffer: Buffer;
  originalname?: string;
  mimetype?: string;
}

/**
 * One file of a batch.
 *
 * `body` is null only when the entry was refused before it could be read -
 * today, a zip entry that would expand past the per-entry limit. It is still
 * reported, with the reason, so the batch's account of itself is complete.
 */
export interface BulkUploadEntry {
  fileName: string;
  body: Buffer | null;
  contentType?: string;
  rejectedReason?: string;
}

/** A file name read through the batch grammar. */
export interface ParsedBulkFileName {
  employeeCode: string;
  documentType: string;
  extension: string;
}

/**
 * `<employee_code>__<document_type>.<ext>`
 *
 * The separator is the LAST `__` before the extension, so an employee code
 * may itself contain one (`EMP__A__PAN.pdf` is EMP__A's PAN). Anything that
 * does not fit is refused - never guessed, never matched by a prefix.
 */
export function parseBulkFileName(raw: string): ParsedBulkFileName | null {
  const base = String(raw ?? '').split(/[\\/]/).pop() ?? '';
  const separator = base.lastIndexOf('__');
  if (separator <= 0) return null;
  const employeeCode = base.slice(0, separator).trim();
  const rest = base.slice(separator + 2);
  const dot = rest.lastIndexOf('.');
  if (dot <= 0) return null;
  const documentType = rest.slice(0, dot).trim().toUpperCase();
  const extension = rest.slice(dot + 1).trim().toLowerCase();
  if (!employeeCode || !documentType || !extension) return null;
  return { employeeCode, documentType, extension };
}

/** Whether the bytes are a zip, by their signature and not their name. */
export function isZip(buffer: Buffer): boolean {
  if (buffer.byteLength < 4) return false;
  if (buffer[0] !== 0x50 || buffer[1] !== 0x4b) return false;
  const pair = `${buffer[2]}:${buffer[3]}`;
  // local file header, empty archive, spanned archive
  return pair === '3:4' || pair === '5:6' || pair === '7:8';
}

/** A zip entry that is not a file we would ever upload. */
function isSkippedZipEntry(name: string): boolean {
  const normalized = name.replace(/\\/g, '/');
  if (normalized.endsWith('/')) return true;
  const parts = normalized.split('/');
  if (parts.some((part) => part === '__MACOSX')) return true;
  const base = parts[parts.length - 1] ?? '';
  return base.startsWith('.');
}

/** The entries of one zip, bounded before and after inflation. */
function entriesFromZip(buffer: Buffer): BulkUploadEntry[] {
  const refused = new Map<string, string>();
  let seen = 0;
  let declaredTotal = 0;
  let tooMany = false;
  let tooLarge = false;

  let unzipped: Record<string, Uint8Array>;
  try {
    unzipped = unzipSync(buffer, {
      filter: (info) => {
        if (isSkippedZipEntry(info.name)) return false;
        seen += 1;
        if (seen > MAX_BULK_FILES) {
          tooMany = true;
          return false;
        }
        const size = Number(info.originalSize ?? 0);
        if (size > MAX_BULK_ENTRY_BYTES) {
          refused.set(info.name, 'FILE_TOO_LARGE');
          return false;
        }
        declaredTotal += size;
        if (declaredTotal > MAX_BULK_ZIP_UNCOMPRESSED_BYTES) {
          tooLarge = true;
          return false;
        }
        return true;
      },
    });
  } catch {
    throw new BadRequestException('the zip could not be read');
  }

  if (tooMany) throw new BadRequestException(`a batch holds at most ${MAX_BULK_FILES} files`);
  if (tooLarge) throw new BadRequestException('the zip expands to more than 100 MB uncompressed');

  const entries: BulkUploadEntry[] = [];
  let actualTotal = 0;
  for (const [name, bytes] of Object.entries(unzipped)) {
    const body = Buffer.from(bytes);
    actualTotal += body.byteLength;
    if (actualTotal > MAX_BULK_ZIP_UNCOMPRESSED_BYTES) {
      throw new BadRequestException('the zip expands to more than 100 MB uncompressed');
    }
    if (body.byteLength > MAX_BULK_ENTRY_BYTES) {
      refused.set(name, 'FILE_TOO_LARGE');
      continue;
    }
    entries.push({ fileName: name, body });
  }
  for (const [name, reason] of refused) {
    entries.push({ fileName: name, body: null, rejectedReason: reason });
  }
  return entries;
}

/** Entries from multipart files: a lone zip is unpacked, anything else is one entry each. */
export function entriesFromFiles(files: UploadedFileLike[]): BulkUploadEntry[] {
  if (files.length > MAX_BULK_FILES) {
    throw new BadRequestException(`a batch holds at most ${MAX_BULK_FILES} files`);
  }
  const only = files[0];
  if (files.length === 1 && only && isZip(only.buffer)) return entriesFromZip(only.buffer);
  return files.map((file) => ({
    fileName: file.originalname ?? 'document',
    body: file.buffer,
    contentType: file.mimetype,
  }));
}

/** Entries from a raw `application/zip` body. */
export function entriesFromRawZip(buffer: Buffer): BulkUploadEntry[] {
  if (!isZip(buffer)) {
    throw new BadRequestException(
      'the body is not a zip: send multipart/form-data, or a real zip as application/zip',
    );
  }
  return entriesFromZip(buffer);
}

/**
 * The raw zip body, read from the request.
 *
 * Express's JSON parser does not touch `application/zip`, so the stream is
 * still intact here. If a deployment ever adds a raw parser for this type,
 * `req.body` is already the Buffer and it is used as-is.
 */
export async function readRawZipBody(request: Request): Promise<Buffer> {
  const parsed = (request as Request & { body?: unknown }).body;
  if (Buffer.isBuffer(parsed)) return parsed;
  const contentType = String(request.headers['content-type'] ?? '')
    .split(';')[0]
    ?.trim()
    .toLowerCase();
  if (contentType !== 'application/zip' && contentType !== 'application/x-zip-compressed') {
    throw new BadRequestException(
      'send the batch as multipart/form-data, or a zip body as application/zip',
    );
  }
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of request) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk as Uint8Array);
    total += buf.byteLength;
    if (total > MAX_RAW_ZIP_BYTES) {
      throw new PayloadTooLargeException('the zip body is larger than 100 MB');
    }
    chunks.push(buf);
  }
  if (total === 0) throw new BadRequestException('the zip body is empty');
  return Buffer.concat(chunks);
}
