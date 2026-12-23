/**
 * THE BULK UPLOAD (O6).
 *
 * Many documents, one request, one account of what happened to each file.
 *
 * WHAT THIS SERVICE DOES NOT DO
 *
 * It does not decide whether bytes are a document. Every accepted entry is
 * handed to `DocumentsService.upload()`, which enforces the empty/oversize
 * limits, sniffs the magic bytes, compares them with the claimed content
 * type, and demands a recorded consent before an Aadhaar or a PAN is
 * accepted. A bulk upload is a loop over the same gate, never a way around
 * it.
 *
 * WHAT IT ADDS
 *
 *   * the file name grammar is resolved against THIS tenant's employees and
 *     THIS tenant's active document types - an unknown code or a retired type
 *     is a refusal with a reason, never a guess;
 *   * one bad file never aborts the batch: each entry is its own attempt and
 *     its own outcome;
 *   * one summary audit row counts the batch, and carries no file contents,
 *     no employee name and no PII.
 */
import { HttpException, Inject, Injectable } from '@nestjs/common';
import { writeAuditLog } from '../audit/audit-log.js';
import { DatabaseService } from '../db/database.service.js';
import { DocumentsService } from '../documents/documents.service.js';
import { safeFileName } from '../documents/document-storage.js';
import type { TenantContext } from '../tenancy/tenant-context.js';
import {
  parseBulkFileName,
  type BulkUploadEntry,
} from './bulk-upload-files.js';

/** What happened to one file. */
export type BulkUploadOutcome = 'UPLOADED' | 'REJECTED' | 'FAILED';

/** One file's line in the answer. */
export interface BulkUploadItem {
  fileName: string;
  employeeCode?: string;
  documentType?: string;
  outcome: BulkUploadOutcome;
  documentId?: string;
  reason?: string;
}

/** The whole batch: every file's outcome, and the counts. */
export interface BulkUploadResult {
  items: BulkUploadItem[];
  summary: { total: number; uploaded: number; rejected: number; failed: number };
}

@Injectable()
export class DocumentBulkUploadService {
  constructor(
    @Inject(DatabaseService) private readonly db: DatabaseService,
    @Inject(DocumentsService) private readonly documents: DocumentsService,
  ) {}

  /**
   * Process one batch.
   *
   * The tenant's vocabulary is read once, in one transaction that closes
   * before the first upload: `withTenant` is not re-entrant, and every upload
   * opens its own.
   */
  async process(context: TenantContext, entries: BulkUploadEntry[]): Promise<BulkUploadResult> {
    const parsed = entries.map((entry) => ({ entry, name: parseBulkFileName(entry.fileName) }));
    const employeeCodes = [
      ...new Set(parsed.flatMap((pair) => (pair.name ? [pair.name.employeeCode] : []))),
    ];
    const documentTypes = [
      ...new Set(parsed.flatMap((pair) => (pair.name ? [pair.name.documentType] : []))),
    ];

    const catalogue = await this.db.withTenant(context.tenantId, async (client) => {
      const employees = new Map<string, string>();
      if (employeeCodes.length > 0) {
        const r = await client.query<{ id: string; employee_code: string }>(
          `SELECT id, employee_code FROM employees
            WHERE tenant_id = $1 AND employee_code = ANY($2::text[])`,
          [context.tenantId, employeeCodes],
        );
        for (const row of r.rows) employees.set(row.employee_code, row.id);
      }
      const types = new Set<string>();
      if (documentTypes.length > 0) {
        const r = await client.query<{ code: string }>(
          `SELECT code FROM document_types
            WHERE tenant_id = $1 AND active AND code = ANY($2::text[])`,
          [context.tenantId, documentTypes],
        );
        for (const row of r.rows) types.add(row.code);
      }
      return { employees, types };
    });

    const items: BulkUploadItem[] = [];
    for (const { entry, name } of parsed) {
      // Refused before it was even read (an entry that would expand past the
      // per-entry limit): reported, not silently dropped.
      if (entry.body === null || entry.rejectedReason) {
        items.push({
          fileName: entry.fileName,
          outcome: 'REJECTED',
          reason: entry.rejectedReason ?? 'FILE_UNREADABLE',
        });
        continue;
      }
      if (!name) {
        items.push({ fileName: entry.fileName, outcome: 'REJECTED', reason: 'FILENAME_FORMAT_INVALID' });
        continue;
      }
      const named = {
        fileName: entry.fileName,
        employeeCode: name.employeeCode,
        documentType: name.documentType,
      };
      const employeeId = catalogue.employees.get(name.employeeCode);
      if (!employeeId) {
        items.push({ ...named, outcome: 'REJECTED', reason: 'EMPLOYEE_NOT_FOUND' });
        continue;
      }
      if (!catalogue.types.has(name.documentType)) {
        items.push({ ...named, outcome: 'REJECTED', reason: 'DOCUMENT_TYPE_NOT_ACTIVE' });
        continue;
      }
      try {
        const document = await this.documents.upload(context, employeeId, {
          body: entry.body,
          fileName: storedFileName(entry.fileName),
          contentType: entry.contentType,
          documentType: name.documentType,
        });
        items.push({ ...named, outcome: 'UPLOADED', documentId: document.id });
      } catch (error) {
        // One file's refusal is that file's line, never the batch's end.
        // An HttpException is a decision about the file (bad bytes, too big,
        // no consent); anything else is a failure of the attempt itself.
        items.push({
          ...named,
          outcome: error instanceof HttpException ? 'REJECTED' : 'FAILED',
          reason: shortReason(error),
        });
      }
    }

    const summary = {
      total: items.length,
      uploaded: items.filter((item) => item.outcome === 'UPLOADED').length,
      rejected: items.filter((item) => item.outcome === 'REJECTED').length,
      failed: items.filter((item) => item.outcome === 'FAILED').length,
    };

    await this.db.withTenant(context.tenantId, async (client) => {
      await writeAuditLog(client, {
        tenantId: context.tenantId,
        actorId: context.userId,
        action: 'documents.bulk_uploaded',
        entity: 'document_bulk_upload',
        after: {
          total: summary.total,
          uploaded: summary.uploaded,
          rejected: summary.rejected,
          failed: summary.failed,
          filenamesOutcomesCount: items.length,
        },
      });
    });

    return { items, summary };
  }
}

/** The name the vault will store: directories and control characters gone. */
function storedFileName(raw: string): string {
  try {
    return safeFileName(raw);
  } catch {
    return 'document';
  }
}

/**
 * A short, safe reason from an error.
 *
 * The message of an HttpException is written for the caller; a database or
 * runtime error is not, so it becomes INTERNAL_ERROR and the details stay in
 * the server's log.
 */
function shortReason(error: unknown): string {
  if (!(error instanceof HttpException)) return 'INTERNAL_ERROR';
  const response = error.getResponse();
  const raw =
    typeof response === 'string'
      ? response
      : ((response as { message?: unknown }).message ?? error.message);
  const message = Array.isArray(raw) ? raw.map(String).join('; ') : String(raw ?? '');
  return (
    message
      // eslint-disable-next-line no-control-regex
      .replace(/[\u0000-\u001f\u007f]+/g, ' ')
      .trim()
      .slice(0, 300) || 'REJECTED'
  );
}
