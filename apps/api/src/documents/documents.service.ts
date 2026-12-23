/**
 * THE DOCUMENT VAULT (design §3.1) and the three gates (design §2.3).
 *
 * WHAT THIS SERVICE IS
 *
 * The metadata of every employee document, the bytes in the bucket, the
 * ledger of what happened to each document, and the three answers that must
 * never be confused with one another:
 *
 *   presence     - has the employee uploaded every required document?
 *   verification - has a LICENSED provider confirmed the identity?
 *   processing   - may payroll proceed?
 *
 * A completed checklist is NOT a verified identity. An override is NOT a
 * completed checklist. The three answers are computed separately and returned
 * separately, and the UI is given three separate words.
 *
 * WHAT THIS SERVICE DOES NOT DO
 *
 * It does not verify anything. There is no provider (design §4.2), so every
 * document that enters the vault is NOT_VERIFIED, and the only thing that
 * can move it is a provider adapter - which does not exist. The
 * `verification_status` column has a CHECK constraint that refuses a
 * VERIFIED row without a real provider id, so even a bug here could not
 * persist a verified document (design §4.4, lock 2).
 *
 * THE TENANT AND THE EMPLOYEE
 *
 * Every read and every write runs inside `withTenant`, so row-level security
 * decides what is visible. A SELF read additionally sets `app.employee_id`
 * (design §2.1), and the policy then narrows the rows to that employee even
 * if the query below forgets its own WHERE clause. The self path therefore
 * queries by TENANT ONLY on purpose: the boundary is the database's, not the
 * service's.
 */
import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Inject,
  Injectable,
  NotFoundException,
  Optional,
} from '@nestjs/common';
import type pg from 'pg';
import { writeAuditLog } from '../audit/audit-log.js';
import { DatabaseService } from '../db/database.service.js';
import {
  buildMissingReport,
  type MissingReport,
  type MissingReportFilters,
} from './missing-report.js';
import type { TenantContext } from '../tenancy/tenant-context.js';
import { IDENTITY_VERIFIER } from '../verification/verification.module.js';
import type {
  IdentityVerificationRequest,
  IdentityVerifier,
  VerificationOutcome,
} from '../verification/identity-verifier.js';
import {
  isDocumentTypeCode,
  isVerifiableDocumentType,
  readAppliesTo,
  type VerifiableDocumentType,
} from './document-types.js';
import { EMPLOYMENT_TYPES } from '../employees/employees.validation.js';
import { isUuid } from '../common/validation.js';
import {
  VIRUS_SCANNER,
  RefusingVirusScanner,
  assertUploadAllowedByVirusScan,
  type VirusScanner,
} from './virus-scan.js';
import {
  checkIdentifierFormat,
  identifierMatchKey as computeIdentifierMatchKey,
  maskIdentifier,
} from './identifier-match.js';
import {
  DOCUMENT_OBJECT_STORE,
  type DocumentObjectStore,
} from './document-storage.js';

/** The largest document this vault accepts (design §3.1). */
export const MAX_UPLOAD_BYTES = 10 * 1024 * 1024;

/** The content types this vault accepts (design §3.1). */
export const ALLOWED_CONTENT_TYPES = ['application/pdf', 'image/png', 'image/jpeg'] as const;

/** The purpose a consent must carry before an Aadhaar or a PAN is accepted. */
export const DOCUMENT_COLLECTION_PURPOSE = 'EMPLOYEE_DOCUMENT_COLLECTION';

export interface UploadInput {
  /** The bytes. */
  body: Buffer;
  /** The name the user gave. */
  fileName: string;
  /** The content type the client claimed. */
  contentType?: string;
  /** The document type, from the closed list. */
  documentType: string;
  /**
   * The Aadhaar or PAN number, for a document of that type.
   *
   * It is used for the masked display form and the keyed match key, and then
   * discarded. It is never written to a column, a log, an audit row or an
   * error message (design §5(b)).
   */
  identifier?: string | null;
  /** The privacy consent that covers the collection (Aadhaar/PAN only). */
  consentId?: string | null;
}

/**
 * WHY the processing gate may be open.
 *
 * Three answers, and they are never the same fact (design §2.3):
 *
 *   DOCUMENTS_PRESENT  every required document is on file;
 *   DOCUMENTS_MISSING  something is missing and nothing excuses it;
 *   OVERRIDE           something is missing and an ADMIN said so, in writing.
 *
 * The third one is a DECISION, not a document status: it changes nothing
 * about the documents and nothing about the identity.
 */
export type ProcessingBasis = 'DOCUMENTS_PRESENT' | 'DOCUMENTS_MISSING' | 'OVERRIDE';

/**
 * An audited admin override, as the gate needs to see it.
 *
 * The override row itself lives in the onboarding module's table; the gate
 * only needs the facts that decide whether it is still in force.
 */
export interface GateOverride {
  id: string;
  actorId: string;
  reason: string;
  grantedAt: string;
  expiresAt: string | null;
  revokedAt: string | null;
}

/** The three gates, as three answers (design §2.3). */
export interface DocumentGates {
  presence: {
    requiredCount: number;
    presentCount: number;
    missing: string[];
    complete: boolean;
    label: string;
  };
  verification: {
    state: string;
    providerId: string | null;
    verifiedAt: string | null;
    /** Whether a verifier is configured at all. False today, always. */
    available: boolean;
    label: string;
  };
  processing: {
    allowed: boolean;
    basis: ProcessingBasis;
    /** Whether the identity itself is confirmed. Never inferred from presence. */
    identityVerified: boolean;
    reason: string;
    label: string;
    /** The override this decision rests on, when there is one. */
    override: {
      id: string;
      actorId: string;
      reason: string;
      grantedAt: string;
      expiresAt: string | null;
    } | null;
  };
}

@Injectable()
export class DocumentsService {
  constructor(
    @Inject(DatabaseService) private readonly db: DatabaseService,
    @Inject(DOCUMENT_OBJECT_STORE) private readonly store: DocumentObjectStore,
    @Inject(IDENTITY_VERIFIER) private readonly verifier: IdentityVerifier,
    @Optional() @Inject(VIRUS_SCANNER) private readonly virusScanner?: VirusScanner,
  ) {}

  // ── the requirement catalogue (tenant data, not code) ────────────────────

  async listRequirements(context: TenantContext): Promise<{ items: any[] }> {
    return this.db.withTenant(context.tenantId, async (client) => {
      const r = await client.query(
        `SELECT id, document_type, label, required, applies_to, retention_months, active, created_at
           FROM document_requirements
          WHERE tenant_id = $1 AND active
          ORDER BY required DESC, document_type`,
        [context.tenantId],
      );
      return { items: r.rows };
    });
  }

  /**
   * Record a requirement (admin, `hr.write`).
   *
   * The catalogue is tenant data: one active requirement per document type
   * (a partial unique index, 0059). A second one for the same type is
   * refused by the database, because two active answers to "which documents
   * do we ask for" is one answer too many.
   */
  /**
   * Who has not submitted which document - computed live, never a stored flag.
   *
   * `exported` writes the audit row a downloaded report must leave: the report
   * names people and their gaps, and a file that leaves the system is a read
   * worth recording.
   */
  async missingReport(
    context: TenantContext,
    filters: MissingReportFilters,
    exported = false,
  ): Promise<MissingReport> {
    return this.db.withTenant(context.tenantId, async (client) => {
      const report = await buildMissingReport(client, context.tenantId, filters);
      if (exported) {
        await writeAuditLog(client, {
          tenantId: context.tenantId,
          actorId: context.userId,
          action: 'documents.missing_report_exported',
          entity: 'document_missing_report',
          after: {
            filters,
            employees: report.employeeCount,
            withProblems: report.rows.length,
            truncated: report.truncated,
          },
        });
      }
      return report;
    });
  }

  async saveRequirement(context: TenantContext, body: any): Promise<any> {
    const documentType = String(body?.documentType ?? '').trim().toUpperCase();
    if (!isDocumentTypeCode(documentType)) {
      throw new BadRequestException('documentType must be an upper-case code like AADHAAR or CONTRACT');
    }
    const required = body?.required === undefined ? true : body.required === true;
    const retentionMonths =
      body?.retentionMonths === undefined || body?.retentionMonths === null
        ? null
        : Number(body.retentionMonths);
    if (retentionMonths !== null && (!Number.isInteger(retentionMonths) || retentionMonths <= 0)) {
      throw new BadRequestException('retentionMonths must be a positive whole number of months');
    }
    let appliesTo: Record<string, unknown>;
    try {
      appliesTo = readAppliesTo(body?.appliesTo);
    } catch (error) {
      throw new BadRequestException((error as Error).message);
    }
    // Narrow the arrays against real ids / employment types.
    if (Array.isArray(appliesTo.employmentTypes)) {
      for (const t of appliesTo.employmentTypes) {
        if (!(EMPLOYMENT_TYPES as readonly string[]).includes(String(t))) {
          throw new BadRequestException(`appliesTo.employmentTypes contains unknown employment type "${t}"`);
        }
      }
    }
    for (const key of ['locationIds', 'departmentIds'] as const) {
      if (Array.isArray(appliesTo[key])) {
        for (const id of appliesTo[key] as unknown[]) {
          if (!isUuid(String(id))) throw new BadRequestException(`appliesTo.${key} must hold uuids`);
        }
      }
    }
    const labelInput = String(body?.label ?? '').trim();
    return this.db.withTenant(context.tenantId, async (client) => {
      const typeRow = await client.query<{ label: string; active: boolean }>(
        `SELECT label, active FROM document_types WHERE tenant_id = $1 AND code = $2`,
        [context.tenantId, documentType],
      );
      if (typeRow.rows.length === 0 || !typeRow.rows[0]!.active) {
        throw new BadRequestException('documentType is not an active document type for this company');
      }
      const label = labelInput || String(typeRow.rows[0]!.label);
      if (label.length > 200) throw new BadRequestException('label must be 200 characters or fewer');
      const existing = await client.query(
        `SELECT id FROM document_requirements
          WHERE tenant_id = $1 AND document_type = $2 AND active`,
        [context.tenantId, documentType],
      );
      const r = existing.rows.length
        ? await client.query(
            `UPDATE document_requirements
                SET label = $3, required = $4, retention_months = $5, applies_to = $6::jsonb, updated_at = now()
              WHERE tenant_id = $1 AND id = $2
              RETURNING id, document_type, label, required, applies_to, retention_months, active, created_at`,
            [context.tenantId, existing.rows[0].id, label, required, retentionMonths, JSON.stringify(appliesTo)],
          )
        : await client.query(
            `INSERT INTO document_requirements (tenant_id, document_type, label, required, retention_months, applies_to, created_by)
             VALUES ($1, $2, $3, $4, $5, $6::jsonb, $7)
             RETURNING id, document_type, label, required, applies_to, retention_months, active, created_at`,
            [context.tenantId, documentType, label, required, retentionMonths, JSON.stringify(appliesTo), context.userId],
          );
      await writeAuditLog(client, {
        tenantId: context.tenantId,
        actorId: context.userId,
        action: 'documents.requirement.set',
        entity: 'document_requirement',
        entityId: r.rows[0].id,
        after: { documentType, label, required, retentionMonths, appliesTo },
      });
      return r.rows[0];
    });
  }

  // ── the document vocabulary of the company (O6) ──────────────────────────

  async listTypes(context: TenantContext, includeInactive = false): Promise<{ items: any[] }> {
    return this.db.withTenant(context.tenantId, async (client) => {
      const r = await client.query(
        `SELECT code, label, verifiable, active, is_standard, retention_months
           FROM document_types
          WHERE tenant_id = $1 ${includeInactive ? '' : 'AND active'}
          ORDER BY is_standard DESC, code`,
        [context.tenantId],
      );
      return { items: r.rows };
    });
  }

  async createType(context: TenantContext, body: any): Promise<any> {
    if (!body || typeof body !== 'object' || Array.isArray(body)) {
      throw new BadRequestException('body must be an object');
    }
    const code = String(body.code ?? '').trim().toUpperCase();
    if (!isDocumentTypeCode(code)) {
      throw new BadRequestException('code must start with a letter and hold upper-case letters, digits or underscores (up to 64)');
    }
    const label = typeof body.label === 'string' ? body.label.trim() : '';
    if (label.length === 0 || label.length > 200) {
      throw new BadRequestException('label is required and must be 200 characters or fewer');
    }
    // Only AADHAAR and PAN may be verifiable: a company cannot invent an
    // authority check nobody performs.
    if (body.verifiable === true && code !== 'AADHAAR' && code !== 'PAN') {
      throw new BadRequestException('a company-added document type cannot be marked verifiable');
    }
    const retentionMonths =
      body.retentionMonths === undefined || body.retentionMonths === null ? null : Number(body.retentionMonths);
    if (retentionMonths !== null && (!Number.isInteger(retentionMonths) || retentionMonths <= 0)) {
      throw new BadRequestException('retentionMonths must be a positive whole number of months');
    }
    return this.db.withTenant(context.tenantId, async (client) => {
      const exists = await client.query(`SELECT 1 FROM document_types WHERE tenant_id = $1 AND code = $2`, [
        context.tenantId,
        code,
      ]);
      if (exists.rows.length > 0) throw new ConflictException(`document type "${code}" already exists`);
      const inserted = await client.query(
        `INSERT INTO document_types (tenant_id, code, label, verifiable, active, is_standard, retention_months, created_by)
         VALUES ($1, $2, $3, false, true, false, $4, $5)
         RETURNING code, label, verifiable, active, is_standard, retention_months`,
        [context.tenantId, code, label, retentionMonths, context.userId],
      );
      await writeAuditLog(client, {
        tenantId: context.tenantId,
        actorId: context.userId,
        action: 'documents.type.created',
        entity: 'document_type',
        after: { code, label, retentionMonths },
      });
      return inserted.rows[0];
    });
  }

  async updateType(context: TenantContext, codeInput: string, body: any): Promise<any> {
    const code = String(codeInput ?? '').trim().toUpperCase();
    if (!isDocumentTypeCode(code)) throw new BadRequestException('invalid document type code');
    if (!body || typeof body !== 'object' || Array.isArray(body)) {
      throw new BadRequestException('body must be an object');
    }
    if (body.code !== undefined && String(body.code).trim().toUpperCase() !== code) {
      throw new BadRequestException('the code of a document type cannot be changed');
    }
    if (body.verifiable !== undefined) {
      throw new BadRequestException('verifiable cannot be changed on a document type');
    }
    return this.db.withTenant(context.tenantId, async (client) => {
      const beforeRows = await client.query(
        `SELECT code, label, verifiable, active, retention_months FROM document_types WHERE tenant_id = $1 AND code = $2`,
        [context.tenantId, code],
      );
      if (beforeRows.rows.length === 0) throw new NotFoundException('document type not found');
      const before = beforeRows.rows[0]!;
      const label = body.label === undefined ? before.label : String(body.label).trim();
      if (label.length === 0 || label.length > 200) {
        throw new BadRequestException('label must be 1 to 200 characters');
      }
      const active = body.active === undefined ? before.active : body.active;
      if (typeof active !== 'boolean') throw new BadRequestException('active must be a boolean');
      const retentionMonths =
        body.retentionMonths === undefined ? before.retention_months : body.retentionMonths === null ? null : Number(body.retentionMonths);
      if (retentionMonths !== null && (!Number.isInteger(retentionMonths) || retentionMonths <= 0)) {
        throw new BadRequestException('retentionMonths must be a positive whole number of months');
      }
      const updated = await client.query(
        `UPDATE document_types SET label = $3, active = $4, retention_months = $5
          WHERE tenant_id = $1 AND code = $2
          RETURNING code, label, verifiable, active, is_standard, retention_months`,
        [context.tenantId, code, label, active, retentionMonths],
      );
      await writeAuditLog(client, {
        tenantId: context.tenantId,
        actorId: context.userId,
        action: 'documents.type.updated',
        entity: 'document_type',
        before: { label: before.label, active: before.active, retentionMonths: before.retention_months },
        after: { code, label, active, retentionMonths },
      });
      return updated.rows[0];
    });
  }

  // ── the documents ───────────────────────────────────────────────────────

  /**
   * The documents of the tenant (admin).
   *
   * The query names the tenant and nothing else: an administrator may see
   * every document of their own tenant.
   */
  async list(context: TenantContext, employeeId?: string): Promise<{ items: any[] }> {
    return this.db.withTenant(context.tenantId, async (client) => {
      const params: unknown[] = [context.tenantId];
      let q = `SELECT id, tenant_id, employee_id, document_type, status, verification_status, format_check,
                      provider_id, verified_at, evidence_ref, identifier_kind, identifier_masked,
                      s3_key, file_name, content_type, size_bytes, sha256, uploaded_by, uploaded_at,
                      supersedes_id, expires_at, created_at
                 FROM employee_documents
                WHERE tenant_id = $1`;
      if (employeeId) {
        q += ` AND employee_id = $2`;
        params.push(employeeId);
      }
      q += ` ORDER BY uploaded_at DESC NULLS LAST, created_at DESC`;
      const r = await client.query(q, params);
      return { items: r.rows.map((row) => this.present(row)) };
    });
  }

  /**
   * The documents of ONE employee, as that employee.
   *
   * The transaction names the EMPLOYEE, and the policy narrows the rows to
   * it. The query below deliberately does NOT filter by employee: the
   * boundary is the database's (design §2.1), and this is how that claim is
   * exercised rather than merely asserted.
   */
  async listForSelf(context: TenantContext, employeeId: string): Promise<{ items: any[] }> {
    return this.withEmployee(context.tenantId, employeeId, async (client) => {
      const r = await client.query(
        `SELECT id, tenant_id, employee_id, document_type, status, verification_status, format_check,
                provider_id, verified_at, evidence_ref, identifier_kind, identifier_masked,
                s3_key, file_name, content_type, size_bytes, sha256, uploaded_by, uploaded_at,
                supersedes_id, expires_at, created_at
           FROM employee_documents
          WHERE tenant_id = $1
          ORDER BY uploaded_at DESC NULLS LAST, created_at DESC`,
        [context.tenantId],
      );
      return { items: r.rows.map((row) => this.present(row)) };
    });
  }

  async get(context: TenantContext, documentId: string): Promise<any> {
    return this.db.withTenant(context.tenantId, async (client) => {
      const r = await client.query(
        `SELECT id, tenant_id, employee_id, document_type, status, verification_status, format_check,
                provider_id, verified_at, evidence_ref, identifier_kind, identifier_masked,
                s3_key, file_name, content_type, size_bytes, sha256, uploaded_by, uploaded_at,
                supersedes_id, expires_at, created_at
           FROM employee_documents
          WHERE tenant_id = $1 AND id = $2`,
        [context.tenantId, documentId],
      );
      if (r.rows.length === 0) throw new NotFoundException('document not found');
      return this.present(r.rows[0]);
    });
  }

  /**
   * Put a document on file.
   *
   * The order matters (design §3.1): the ROW is written first, as
   * PENDING_UPLOAD, and is only activated after the object is in the bucket.
   * An object with no row is a reconciliation problem; a row that says
   * UPLOADED without an object is a lie. The row is the truth, and it is
   * activated last.
   *
   * A replacement is a NEW row: the previous document of the same type moves
   * to SUPERSEDED and keeps its own key, its own digest and its own history,
   * so an auditor's "what did we see at the time" answer survives.
   *
   * `scope` decides which transaction the row is written in. On the SELF
   * surface the scope is `EMPLOYEE`: the transaction names the employee as
   * well as the tenant, so the row-level-security policy narrows the write
   * to that employee. A self request therefore cannot write a document for a
   * colleague - not because the service checked, but because the database
   * refuses the row (design §2.1).
   */
  async upload(
    context: TenantContext,
    employeeId: string,
    input: UploadInput,
    scope: 'TENANT' | 'EMPLOYEE' = 'TENANT',
  ): Promise<any> {
    const documentType = String(input.documentType ?? '').trim().toUpperCase();
    if (!isDocumentTypeCode(documentType)) {
      throw new BadRequestException('documentType must be an upper-case code like AADHAAR');
    }
    const body = input.body ?? Buffer.alloc(0);
    if (body.byteLength === 0) throw new BadRequestException('the file is empty');
    if (body.byteLength > MAX_UPLOAD_BYTES) {
      throw new BadRequestException(
        `the file is larger than the ${Math.floor(MAX_UPLOAD_BYTES / (1024 * 1024))} MB limit`,
      );
    }
    const sniffed = sniffContentType(body);
    if (!sniffed) {
      throw new BadRequestException(
        'the file is not a PDF, a PNG or a JPEG: the content is checked, not the name',
      );
    }
    const claimed = String(input.contentType ?? '').split(';')[0]?.trim().toLowerCase() ?? '';
    if (claimed && !(ALLOWED_CONTENT_TYPES as readonly string[]).includes(claimed)) {
      throw new BadRequestException('the content type is not one of PDF, PNG or JPEG');
    }
    if (claimed && claimed !== sniffed) {
      throw new BadRequestException('the content does not match the content type it was sent as');
    }

    // The identifier: masked, keyed, and then forgotten.
    let identifierKind: VerifiableDocumentType | null = null;
    let identifierMasked: string | null = null;
    let identifierMatchKey: string | null = null;
    let formatCheck: 'NOT_CHECKED' | 'WELL_FORMED' | 'MALFORMED' = 'NOT_CHECKED';
    const isIdentityDocument = documentType === 'AADHAAR' || documentType === 'PAN';
    if (isIdentityDocument) {
      identifierKind = documentType as VerifiableDocumentType;
      const raw = String(input.identifier ?? '').trim();
      if (raw.length === 0) {
        throw new BadRequestException(
          'an Aadhaar or a PAN document needs the number it carries, so it can be masked and matched',
        );
      }
      identifierMasked = maskIdentifier(identifierKind, raw);
      identifierMatchKey = computeIdentifierMatchKey(identifierKind, raw);
      formatCheck = checkIdentifierFormat(identifierKind, raw);
      // The clear value goes out of scope here: it is not written anywhere.
    }

    // The consent (design §3.1). Aadhaar s.29(3) requires the purpose to be
    // given in writing before identity information is used or disclosed, so
    // the consent is checked BEFORE the document is accepted, not after.
    let consentId: string | null = null;
    if (isIdentityDocument) {
      consentId = await this.requireConsent(context.tenantId, employeeId, input.consentId ?? null);
    }

    // Virus scan BEFORE any row or object is written. The default scanner
    // refuses to claim a scan (`scanned: false`, status NOT_SCANNED); only a
    // real `stream: OK` from clamd yields CLEAN. An infected file is refused
    // here and never stored.
    const virusScan = await (this.virusScanner ?? new RefusingVirusScanner()).scan(body);
    assertUploadAllowedByVirusScan(virusScan);

    return this.transaction(context.tenantId, employeeId, scope, async (client) => {
      const employee = await client.query(
        `SELECT id FROM employees WHERE tenant_id = $1 AND id = $2`,
        [context.tenantId, employeeId],
      );
      if (employee.rows.length === 0) throw new NotFoundException('employee not found');

      // The company's own vocabulary decides which document types exist,
      // not a hard-coded list of nine. A retired type cannot be uploaded.
      const typeRow = await client.query<{ active: boolean }>(
        `SELECT active FROM document_types WHERE tenant_id = $1 AND code = $2`,
        [context.tenantId, documentType],
      );
      if (typeRow.rows.length === 0 || !typeRow.rows[0]!.active) {
        throw new BadRequestException('documentType is not an active document type for this company');
      }

      // 1. The row, first, as PENDING_UPLOAD.
      const inserted = await client.query(
        `INSERT INTO employee_documents
           (tenant_id, employee_id, document_type, status, verification_status, format_check,
            identifier_kind, identifier_masked, identifier_match_key, file_name, content_type,
            uploaded_by, consent_id, virus_scan_status, virus_scan_engine)
         VALUES ($1, $2, $3, 'PENDING_UPLOAD', 'NOT_VERIFIED', $4, $5, $6, $7, $8, $9, $10, $11, $12, $13)
         RETURNING id`,
        [
          context.tenantId,
          employeeId,
          documentType,
          formatCheck,
          identifierKind,
          identifierMasked,
          identifierMatchKey,
          input.fileName,
          sniffed,
          context.userId,
          consentId,
          virusScan.status,
          virusScan.scanned ? virusScan.engine : null,
        ],
      );
      const documentId = inserted.rows[0].id as string;

      let stored;
      try {
        // 2. The bytes, into the tenant's own prefix.
        stored = await this.store.put(
          context.tenantId,
          employeeId,
          documentId,
          input.fileName,
          body,
          sniffed,
        );
      } catch (error) {
        // The row never became a document: it stays PENDING_UPLOAD, which the
        // checklist does not count and the ledger has no event for. The
        // application cannot DELETE a document (0057), and a row that says
        // "this upload never finished" is more honest than a row that was
        // quietly removed.
        throw error;
      }

      // 3. The previous document of this type is superseded, not overwritten.
      const previous = await client.query(
        `SELECT id FROM employee_documents
          WHERE tenant_id = $1 AND employee_id = $2 AND document_type = $3 AND status = 'UPLOADED'`,
        [context.tenantId, employeeId, documentType],
      );
      for (const old of previous.rows) {
        await client.query(
          `UPDATE employee_documents SET status = 'SUPERSEDED' WHERE tenant_id = $1 AND id = $2`,
          [context.tenantId, old.id],
        );
        await this.event(client, context, old.id as string, employeeId, 'SUPERSEDED', {
          supersededBy: documentId,
        });
        await writeAuditLog(client, {
          tenantId: context.tenantId,
          actorId: context.userId,
          action: 'documents.superseded',
          entity: 'employee_document',
          entityId: old.id as string,
          after: { documentType, supersededBy: documentId },
        });
      }

      // 4. The row is activated - now, and only now, it is a document.
      const activated = await client.query(
        `UPDATE employee_documents
            SET status = 'UPLOADED', s3_key = $3, sha256 = $4, size_bytes = $5,
                content_type = $6, uploaded_at = now()
          WHERE tenant_id = $1 AND id = $2
          RETURNING id, tenant_id, employee_id, document_type, status, verification_status, format_check,
                    provider_id, verified_at, evidence_ref, identifier_kind, identifier_masked,
                    s3_key, file_name, content_type, size_bytes, sha256, uploaded_by, uploaded_at,
                    supersedes_id, expires_at, created_at`,
        [context.tenantId, documentId, stored.key, stored.sha256, stored.sizeBytes, sniffed],
      );

      // 5. The event, and the audit row - in the same transaction.
      await this.event(client, context, documentId, employeeId, 'UPLOADED', {
        documentType,
        // The file name and the number are NOT here: the audit trail is a
        // place a number must never reach (design §5(b)).
        sha256: stored.sha256,
        sizeBytes: stored.sizeBytes,
      });
      await writeAuditLog(client, {
        tenantId: context.tenantId,
        actorId: context.userId,
        action: 'documents.uploaded',
        entity: 'employee_document',
        entityId: documentId,
        after: { documentType, status: 'UPLOADED', verificationStatus: 'NOT_VERIFIED' },
      });

      return this.present(activated.rows[0]);
    });
  }

  /**
   * The bytes of a document.
   *
   * Downloaded THROUGH THE API and not by a presigned URL, because every read
   * of an Aadhaar scan should be an audited event, and a presigned URL is a
   * bearer token that escapes the audit trail (design §2.2). The download is
   * recorded in the ledger and in the audit chain; the file name and the
   * number are not.
   */
  async download(
    context: TenantContext,
    documentId: string,
    scope: 'TENANT' | 'EMPLOYEE' = 'TENANT',
    employeeId?: string,
  ): Promise<{ body: Buffer; contentType: string; fileName: string; verificationStatus: string }> {
    // The same transaction choice as the upload: the SELF surface runs every
    // read and write in `withSelf`, so the row-level-security policy narrows
    // the document (and its event ledger) to the caller's own employee. A
    // colleague's document id is simply not found - the database says so, not
    // a WHERE clause the handler remembered to write.
    if (scope === 'EMPLOYEE' && !employeeId) {
      throw new ForbiddenException('a self download needs the employee it acts as');
    }
    const run = <T>(fn: (client: pg.PoolClient) => Promise<T>): Promise<T> =>
      scope === 'EMPLOYEE'
        ? this.withEmployee(context.tenantId, employeeId as string, fn)
        : this.db.withTenant(context.tenantId, fn);
    const row = await run(async (client) => {
      const r = await client.query(
        `SELECT id, employee_id, document_type, status, s3_key, file_name, content_type, verification_status
           FROM employee_documents
          WHERE tenant_id = $1 AND id = $2`,
        [context.tenantId, documentId],
      );
      return r.rows[0];
    });
    if (!row) throw new NotFoundException('document not found');
    if (row.status !== 'UPLOADED' || !row.s3_key) {
      throw new BadRequestException(`the document is ${row.status}; there is nothing to download`);
    }
    const object = await this.store.get(context.tenantId, row.s3_key as string);
    await run(async (client) => {
      await this.event(client, context, documentId, row.employee_id, 'DOWNLOADED', {
        documentType: row.document_type,
      });
      await writeAuditLog(client, {
        tenantId: context.tenantId,
        actorId: context.userId,
        action: 'documents.downloaded',
        entity: 'employee_document',
        entityId: documentId,
        after: { documentType: row.document_type },
      });
    });
    return {
      body: object.body,
      contentType: object.contentType ?? row.content_type ?? 'application/octet-stream',
      fileName: row.file_name ?? 'document',
      verificationStatus: (row.verification_status as string) ?? 'NOT_VERIFIED',
    };
  }

  /**
   * Withdraw a document.
   *
   * The row is not deleted - it is evidence - it moves to WITHDRAWN and the
   * ledger records it. The application cannot DELETE a document at all
   * (0057): the erasure path is the sanctioned privacy workflow.
   */
  async withdraw(context: TenantContext, documentId: string, reason?: string): Promise<any> {
    return this.db.withTenant(context.tenantId, async (client) => {
      const r = await client.query(
        `UPDATE employee_documents
            SET status = 'WITHDRAWN'
          WHERE tenant_id = $1 AND id = $2 AND status IN ('UPLOADED', 'PENDING_UPLOAD')
          RETURNING id, employee_id, document_type, status, verification_status, format_check`,
        [context.tenantId, documentId],
      );
      if (r.rows.length === 0) throw new NotFoundException('document not found');
      await this.event(client, context, documentId, r.rows[0].employee_id, 'WITHDRAWN', {
        reason: reason ?? null,
      });
      await writeAuditLog(client, {
        tenantId: context.tenantId,
        actorId: context.userId,
        action: 'documents.withdrawn',
        entity: 'employee_document',
        entityId: documentId,
        after: { documentType: r.rows[0].document_type, status: 'WITHDRAWN' },
      });
      return this.present(r.rows[0]);
    });
  }

  // ── the verification seam ───────────────────────────────────────────────

  /**
   * Ask the verifier about a document.
   *
   * The ONLY adapter is the noop, which answers NOT_VERIFIED with the reason
   * NO_VERIFIER_CONFIGURED. This method therefore moves nothing today, and
   * that is the point: the seam exists, it is wired, and it reports that no
   * verification service is configured.
   *
   * A VERIFIED answer is only ever written when it names a real provider.
   * The service refuses it if the provider id is missing or is 'none' - and
   * the database refuses it too (0057), so the row cannot exist without one.
   */
  async requestVerification(context: TenantContext, documentId: string): Promise<any> {
    const document = await this.db.withTenant(context.tenantId, async (client) => {
      const r = await client.query(
        `SELECT id, employee_id, document_type, status, verification_status, provider_id, verified_at,
                evidence_ref, s3_key, sha256, content_type, consent_id
           FROM employee_documents
          WHERE tenant_id = $1 AND id = $2`,
        [context.tenantId, documentId],
      );
      return r.rows[0];
    });
    if (!document) throw new NotFoundException('document not found');
    if (!isVerifiableDocumentType(document.document_type)) {
      return {
        documentId,
        outcome: { status: 'NOT_VERIFIED' as const, reason: 'UNSUPPORTED_DOCUMENT_TYPE' as const },
        document: {
          id: document.id,
          documentType: document.document_type,
          verificationStatus: document.verification_status,
          providerId: document.provider_id ?? null,
          verifiedAt: document.verified_at ?? null,
        },
      };
    }
    if (document.status !== 'UPLOADED') {
      throw new BadRequestException(`the document is ${document.status}; there is nothing to verify`);
    }
    if (!document.consent_id) {
      // A request that leaves the building must first have a recorded
      // consent/purpose (design §4.5).
      throw new ForbiddenException(
        'the document has no recorded consent: an identity check cannot leave the building without one',
      );
    }

    const request: IdentityVerificationRequest = {
      tenantId: context.tenantId,
      employeeId: document.employee_id,
      documentId: document.id,
      documentType: document.document_type,
      // The vault does not store the clear number (design §5(b)), so there is
      // nothing to send. It is null, and it stays null until a licensed
      // provider's flow is designed with the owner.
      identifier: null,
      documentObject: {
        key: document.s3_key ?? '',
        sha256: document.sha256 ?? '',
        contentType: document.content_type ?? 'application/octet-stream',
      },
      consentRef: document.consent_id,
    };

    await this.db.withTenant(context.tenantId, async (client) => {
      await this.event(client, context, documentId, document.employee_id, 'VERIFICATION_REQUESTED', {
        documentType: document.document_type,
        provider: this.verifier.providerId,
      });
      await writeAuditLog(client, {
        tenantId: context.tenantId,
        actorId: context.userId,
        action: 'documents.verification.requested',
        entity: 'employee_document',
        entityId: documentId,
        after: { documentType: document.document_type, provider: this.verifier.providerId },
      });
    });

    const outcome = await this.verifier.verify(request);
    return this.applyOutcome(context, document, outcome);
  }

  /** Write an outcome to the document - and to the ledger. */
  private async applyOutcome(context: TenantContext, document: any, outcome: VerificationOutcome): Promise<any> {
    // The guard the database also keeps: a VERIFIED answer without a real
    // provider is not written. It is REFUSED, loudly.
    if (outcome.status === 'VERIFIED') {
      const providerId = String(outcome.providerId ?? '').trim();
      if (providerId.length === 0 || providerId === 'none') {
        throw new ForbiddenException(
          'refusing to record a verified document without a real provider: the verification seam has nothing to record',
        );
      }
    }
    if (outcome.status === 'PENDING' && this.verifier.providerId === 'none') {
      throw new ForbiddenException('refusing to record a pending verification from a verifier that verifies nothing');
    }

    return this.db.withTenant(context.tenantId, async (client) => {
      const providerId =
        outcome.status === 'VERIFIED' || outcome.status === 'FAILED' || outcome.status === 'INCONCLUSIVE'
          ? outcome.providerId
          : outcome.status === 'PENDING'
            ? this.verifier.providerId
            : null;
      const updated = await client.query(
        `UPDATE employee_documents
            SET verification_status = $3,
                provider_id = $4,
                verified_at = $5,
                evidence_ref = $6
          WHERE tenant_id = $1 AND id = $2
          RETURNING id, employee_id, document_type, status, verification_status, format_check,
                    provider_id, verified_at, evidence_ref`,
        [
          context.tenantId,
          document.id,
          outcome.status,
          providerId,
          outcome.status === 'VERIFIED' ? outcome.verifiedAt : null,
          outcome.status === 'VERIFIED' ? outcome.evidenceRef : null,
        ],
      );
      await this.event(client, context, document.id, document.employee_id, 'VERIFICATION_RESULT', {
        status: outcome.status,
        reason: 'reason' in outcome ? outcome.reason : null,
      });
      await writeAuditLog(client, {
        tenantId: context.tenantId,
        actorId: context.userId,
        action: 'documents.verification.result',
        entity: 'employee_document',
        entityId: document.id,
        after: { status: outcome.status, providerId },
      });
      if (outcome.status === 'VERIFIED') {
        // The evidence a provider leaves behind. Its provider_id may not be
        // 'none' (0058), and the row above may not be VERIFIED without one
        // (0057): the two have to agree.
        await client.query(
          `INSERT INTO document_verification_evidence
             (tenant_id, document_id, employee_id, provider_id, provider_ref, method, verified_at, evidence_ref, outcome, created_by)
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8, 'VERIFIED', $9)`,
          [
            context.tenantId,
            document.id,
            document.employee_id,
            outcome.providerId,
            outcome.providerRef,
            outcome.method,
            outcome.verifiedAt,
            outcome.evidenceRef,
            context.userId,
          ],
        );
      }
      return {
        documentId: document.id,
        outcome: {
          status: outcome.status,
          reason: 'reason' in outcome ? outcome.reason : null,
          providerId: providerId ?? null,
        },
        document: this.present(updated.rows[0]),
      };
    });
  }

  // ── the checklist and the three gates ───────────────────────────────────

  /**
   * The checklist and the three gates of one employee.
   *
   * The three answers are computed separately and returned separately. The
   * processing answer is a decision, not a document status, and it never
   * inherits a verification claim: with no provider configured, a complete
   * checklist is still "not verified", and the reason says so.
   *
   * `scope` decides whether the transaction names the EMPLOYEE as well as the
   * tenant. On the self surface it does, and the policy narrows the rows to
   * that employee.
   *
   * `override` is an audited admin decision (design §3.7). It opens the
   * THIRD gate - processing - and it does not touch the second one: the
   * identity of a person whose documents are missing is still NOT verified.
   */
  async checklist(
    context: TenantContext,
    employeeId: string,
    scope: 'TENANT' | 'EMPLOYEE' = 'TENANT',
    override: GateOverride | null = null,
  ): Promise<any> {
    const requirements = await this.db.withTenant(context.tenantId, async (client) => {
      const r = await client.query(
        `SELECT id, document_type, label, required FROM document_requirements
          WHERE tenant_id = $1 AND active ORDER BY required DESC, document_type`,
        [context.tenantId],
      );
      return r.rows;
    });
    const documents =
      scope === 'EMPLOYEE'
        ? await this.withEmployee(context.tenantId, employeeId, async (client) => {
            const r = await client.query(
              `SELECT id, document_type, status, verification_status, format_check, provider_id, verified_at,
                      identifier_masked
                 FROM employee_documents
                WHERE tenant_id = $1
                  AND status = 'UPLOADED'`,
              [context.tenantId],
            );
            return r.rows;
          })
        : await this.db.withTenant(context.tenantId, async (client) => {
            const r = await client.query(
              `SELECT id, document_type, status, verification_status, format_check, provider_id, verified_at,
                      identifier_masked
                 FROM employee_documents
                WHERE tenant_id = $1 AND employee_id = $2 AND status = 'UPLOADED'`,
              [context.tenantId, employeeId],
            );
            return r.rows;
          });
    const gates = computeGates(requirements, documents, this.verifier, override);
    return {
      employeeId,
      requirements: requirements.map((row) => ({
        id: row.id,
        documentType: row.document_type,
        label: row.label,
        required: row.required,
      })),
      documents: documents.map((row) => ({
        id: row.id,
        documentType: row.document_type,
        status: row.status,
        verificationStatus: row.verification_status,
        formatCheck: row.format_check,
        providerId: row.provider_id,
        verifiedAt: row.verified_at,
        identifierMasked: row.identifier_masked,
      })),
      gates,
    };
  }

  // ── helpers ─────────────────────────────────────────────────────────────

  /**
   * A transaction that names the EMPLOYEE as well as the tenant.
   *
   * `withSelf` is the self principal's transaction (design §2.1): it sets
   * `app.employee_id` alongside `app.tenant_id`, transaction-locally, so a
   * pooled connection can never carry one request's employee into the next
   * request's query. The policy on the document tables then narrows the rows
   * to that employee even if the query forgets its WHERE clause.
   */
  private async withEmployee<T>(
    tenantId: string,
    employeeId: string,
    fn: (client: pg.PoolClient) => Promise<T>,
  ): Promise<T> {
    return this.db.withSelf(tenantId, employeeId, fn);
  }

  /**
   * The transaction a write happens in, chosen by the scope.
   *
   * `EMPLOYEE` is the self principal's transaction and `TENANT` is the
   * administrator's. Nothing else changes between them: the same queries,
   * the same events, the same audit rows. The only difference is the second
   * dimension the policy reads, and that is the whole point of it.
   */
  private transaction<T>(
    tenantId: string,
    employeeId: string,
    scope: 'TENANT' | 'EMPLOYEE',
    fn: (client: pg.PoolClient) => Promise<T>,
  ): Promise<T> {
    return scope === 'EMPLOYEE'
      ? this.withEmployee(tenantId, employeeId, fn)
      : this.db.withTenant(tenantId, fn);
  }

  /** The consent that covers the collection of an identity document. */
  private async requireConsent(
    tenantId: string,
    employeeId: string,
    consentId: string | null,
  ): Promise<string> {
    return this.db.withTenant(tenantId, async (client) => {
      const params: unknown[] = [tenantId, employeeId, DOCUMENT_COLLECTION_PURPOSE];
      let q = `SELECT id FROM privacy_consents WHERE tenant_id = $1 AND employee_id = $2 AND purpose = $3`;
      if (consentId) {
        q += ` AND id = $4`;
        params.push(consentId);
      }
      q += ` ORDER BY recorded_at DESC LIMIT 1`;
      const r = await client.query(q, params);
      if (r.rows.length === 0) {
        throw new ForbiddenException(
          `no recorded consent for purpose ${DOCUMENT_COLLECTION_PURPOSE}: the purpose must be given in writing before identity information is accepted`,
        );
      }
      return r.rows[0].id as string;
    });
  }

  /** One row of the ledger. */
  private async event(
    client: pg.PoolClient,
    context: TenantContext,
    documentId: string,
    employeeId: string,
    event: string,
    detail: Record<string, unknown>,
  ): Promise<void> {
    await client.query(
      `INSERT INTO employee_document_events (tenant_id, document_id, employee_id, event, detail, actor_id)
       VALUES ($1, $2, $3, $4, $5::jsonb, $6)`,
      [context.tenantId, documentId, employeeId, event, JSON.stringify(detail), context.userId],
    );
  }

  /** What a document row looks like on the way out. */
  private present(row: any): any {
    if (!row) return row;
    return {
      id: row.id,
      tenantId: row.tenant_id,
      employeeId: row.employee_id,
      documentType: row.document_type,
      status: row.status,
      verificationStatus: row.verification_status,
      virusScanStatus: row.virus_scan_status ?? 'NOT_SCANNED',
      formatCheck: row.format_check,
      providerId: row.provider_id ?? null,
      verifiedAt: row.verified_at ?? null,
      evidenceRef: row.evidence_ref ?? null,
      identifierKind: row.identifier_kind ?? null,
      identifierMasked: row.identifier_masked ?? null,
      objectKey: row.s3_key ?? null,
      fileName: row.file_name ?? null,
      contentType: row.content_type ?? null,
      sizeBytes: row.size_bytes ?? null,
      sha256: row.sha256 ?? null,
      uploadedBy: row.uploaded_by ?? null,
      uploadedAt: row.uploaded_at ?? null,
      supersedesId: row.supersedes_id ?? null,
      expiresAt: row.expires_at ?? null,
      createdAt: row.created_at ?? null,
    };
  }
}

/**
 * The three gates, computed (design §2.3).
 *
 * Kept as a pure function so it can be pinned by a test without a database.
 *
 * THE OVERRIDE IS NOT A VERIFICATION
 *
 * The `override` argument opens the THIRD gate - processing - and touches
 * nothing else. The verification answer is computed from the documents and
 * the verifier alone, exactly as it was before an override existed, and the
 * identity of a person whose documents are missing is still NOT confirmed.
 * A caller that passes an override cannot make `verification.state` read
 * `VERIFIED`: there is no code path from the override to that field.
 */
export function computeGates(
  requirements: Array<{ document_type: string; label?: string; required?: boolean }>,
  documents: Array<{
    document_type: string;
    status?: string;
    verification_status?: string;
    provider_id?: string | null;
    verified_at?: string | null;
  }>,
  verifier?: { providerId: string },
  override?: GateOverride | null,
  now: Date = new Date(),
): DocumentGates {
  const required = requirements.filter((r) => r.required !== false);
  const present = new Set(
    documents.filter((d) => d.status === 'UPLOADED').map((d) => d.document_type),
  );
  const missing = required.filter((r) => !present.has(r.document_type)).map((r) => r.document_type);

  // ── gate 1: presence ──
  const presence = {
    requiredCount: required.length,
    presentCount: required.filter((r) => present.has(r.document_type)).length,
    missing,
    complete: missing.length === 0,
    label:
      required.length === 0
        ? 'No document requirements are configured'
        : `Documents on file: ${required.filter((r) => present.has(r.document_type)).length} of ${required.length}`,
  };

  // ── gate 2: verification ──
  const identityDocuments = documents.filter(
    (d) => d.document_type === 'AADHAAR' || d.document_type === 'PAN',
  );
  const verified = identityDocuments.find(
    (d) =>
      d.verification_status === 'VERIFIED' &&
      Boolean(d.provider_id) &&
      String(d.provider_id) !== 'none' &&
      Boolean(d.verified_at),
  );
  const verificationState = verified
    ? 'VERIFIED'
    : identityDocuments.length === 0
      ? 'NOT_VERIFIED'
      : identityDocuments.some((d) => d.verification_status === 'INCONCLUSIVE')
        ? 'INCONCLUSIVE'
        : identityDocuments.some((d) => d.verification_status === 'FAILED')
          ? 'FAILED'
          : identityDocuments.some((d) => d.verification_status === 'PENDING')
            ? 'PENDING'
            : 'NOT_VERIFIED';
  const available = Boolean(verifier && verifier.providerId && verifier.providerId !== 'none');
  const verification = {
    state: verificationState,
    providerId: verified?.provider_id ?? null,
    verifiedAt: verified?.verified_at ?? null,
    available,
    label: available
      ? `Identity verification: ${verificationState.toLowerCase().replace('_', ' ')}`
      : 'Identity verification: not available',
  };

  // ── gate 3: processing allowed ──
  // A DECISION, not a document status. Presence is what it answers from
  // (design §2.3: presence, or an audited override); the identity is
  // reported beside it and never merged into it. With no provider
  // configured, a complete checklist is still "not verified", and the reason
  // says exactly that.
  //
  // An override is IN FORCE when it has not been revoked and has not
  // expired. An expired override is a decision that ran out, and a run must
  // not be excused by it.
  const overrideInForce =
    override !== undefined &&
    override !== null &&
    !override.revokedAt &&
    (override.expiresAt === null || new Date(override.expiresAt).getTime() > now.getTime());
  const basis: ProcessingBasis =
    missing.length === 0 ? 'DOCUMENTS_PRESENT' : overrideInForce ? 'OVERRIDE' : 'DOCUMENTS_MISSING';
  const identityVerified = verificationState === 'VERIFIED';
  const overrideFacts =
    basis === 'OVERRIDE' && override
      ? {
          id: override.id,
          actorId: override.actorId,
          reason: override.reason,
          grantedAt: override.grantedAt,
          expiresAt: override.expiresAt,
        }
      : null;
  const identityWords = identityVerified
    ? 'The identity was confirmed by a provider.'
    : 'The identity is NOT verified: no verification service is configured.';
  const processing = {
    allowed: basis === 'DOCUMENTS_PRESENT' || basis === 'OVERRIDE',
    basis,
    identityVerified,
    reason:
      basis === 'DOCUMENTS_PRESENT'
        ? identityVerified
          ? 'All required documents are on file and the identity was confirmed by a provider.'
          : 'All required documents are on file. This is NOT an identity verification: no verification service is configured.'
        : basis === 'OVERRIDE'
          ? `Processing allowed by override - identity ${identityVerified ? 'confirmed by a provider' : 'NOT verified'}. ` +
            `Override ${overrideFacts!.id} was granted by ${overrideFacts!.actorId} on ${overrideFacts!.grantedAt}: ` +
            `${overrideFacts!.reason} ${identityWords}`
          : `Missing required document(s): ${missing.join(', ')}.`,
    label:
      basis === 'DOCUMENTS_PRESENT'
        ? 'Payroll processing: allowed on documents on file'
        : basis === 'OVERRIDE'
          ? `Payroll processing: allowed by override - identity ${identityVerified ? 'confirmed by a provider' : 'NOT verified'}`
          : 'Payroll processing: not allowed - required documents are missing',
    override: overrideFacts,
  };

  return { presence, verification, processing };
}

/**
 * The content type of the bytes, sniffed.
 *
 * The name a client sends is not trusted: the bytes are. A file that says
 * it is a PDF and is not one is refused before it reaches the bucket.
 */
export function sniffContentType(body: Buffer): string | null {
  if (!body || body.byteLength < 4) return null;
  if (body.subarray(0, 4).toString('latin1') === '%PDF') return 'application/pdf';
  if (
    body.byteLength >= 8 &&
    body[0] === 0x89 &&
    body[1] === 0x50 &&
    body[2] === 0x4e &&
    body[3] === 0x47 &&
    body[4] === 0x0d &&
    body[5] === 0x0a &&
    body[6] === 0x1a &&
    body[7] === 0x0a
  ) {
    return 'image/png';
  }
  if (body[0] === 0xff && body[1] === 0xd8 && body[2] === 0xff) return 'image/jpeg';
  return null;
}
