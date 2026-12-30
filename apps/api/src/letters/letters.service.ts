/**
 * THE OFFER LETTER (design §3.3, §5(e)).
 *
 * WHAT A LETTER IS HERE
 *
 * A letter is a RECORD: the employer's offer, the employee's compensation,
 * the terms, and a tamper-evident record of who recorded it and when. The
 * PDF is a rendering of that record, and the bytes live in the bucket.
 *
 * THE NUMBERS ARE THE EMPLOYEE'S ACTUAL COMPENSATION
 *
 * The compensation table is the effective salary version's own figures,
 * read from the database at the moment the letter is issued. Nothing is
 * typed into a form: the letter states what the salary version says, and it
 * keeps the id of the version it was derived from.
 *
 * THE SIGNATURE IS NOT A SIGNATURE
 *
 * The letter carries a TAMPER-EVIDENT RECORD: a digest over the content, the
 * signer and the time, stored with the letter and verifiable against it. It
 * is NOT a digital signature under the IT Act 2000 and NOT an electronic
 * signature under the Second Schedule - those need a licensed provider, and
 * the `EsignProvider` seam is where one would arrive (design §5(e)).
 *
 * So every surface says "Electronically signed - tamper-evident record", and
 * the employee's acceptance is audited as `letter.accepted` and never as
 * `letter.signed`.
 */
import {
  BadRequestException,
  Inject,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { createHash, randomUUID } from 'node:crypto';
import type pg from 'pg';
import {
  contentDigest,
  letterSignature,
  offerLetterFileName,
  renderOfferLetterPdf,
  verifyLetterSignature,
  type OfferLetterContent,
  type OfferLetterLine,
} from '@hrms/letters';
import { writeAuditLog } from '../audit/audit-log.js';
import { DatabaseService } from '../db/database.service.js';
import type { TenantContext } from '../tenancy/tenant-context.js';
import { ESIGN_PROVIDER } from './esign/esign.module.js';
import type { EsignProvider } from './esign/esign-provider.js';
import {
  LETTER_OBJECT_STORE,
  type LetterObjectStore,
} from './letter-storage.js';

/**
 * The terms the letter carries.
 *
 * They say what the figures are and where they come from, and nothing more.
 * A letter must not state a statutory rule it cannot cite, and it must not
 * claim to be a contract: whether an offer is enforceable is a question of
 * law, and this document does not answer it.
 */
export const DEFAULT_LETTER_TERMS: ReadonlyArray<string> = [
  'Your compensation is the one stated above, taken from your salary version effective on the date of this letter.',
  'The monthly figures are the amounts stated in that salary version. Anything the payroll engine computes from them at run time is not stated here.',
  'Statutory contributions and deductions are computed on the actual wages of each pay period, under the law in force at the time.',
  'Your employment is subject to the policies of the company and to the terms of your appointment.',
];

@Injectable()
export class LettersService {
  constructor(
    @Inject(DatabaseService) private readonly db: DatabaseService,
    @Inject(LETTER_OBJECT_STORE) private readonly store: LetterObjectStore,
    @Inject(ESIGN_PROVIDER) private readonly esign: EsignProvider,
  ) {}

  /**
   * Issue an offer letter.
   *
   * The order: read the compensation, build the content, digest it, sign it,
   * render it, put the bytes in the bucket, and THEN write the row and the
   * audit row in one transaction. An object with no row is a reconciliation
   * problem; a row with no object is a lie. The row is written last, and it
   * is written together with the audit row, so the two cannot disagree.
   */
  async generate(context: TenantContext, employeeId: string): Promise<any> {
    const assembled = await this.db.withTenant(context.tenantId, async (client) => {
      const person = await client.query(
        `SELECT e.id, e.employee_code, e.full_name, e.date_of_joining, e.designation_id, e.department_id,
                e.location_id, d.name AS designation, dep.name AS department
           FROM employees e
           LEFT JOIN designations d ON d.tenant_id = e.tenant_id AND d.id = e.designation_id
           LEFT JOIN departments dep ON dep.tenant_id = e.tenant_id AND dep.id = e.department_id
          WHERE e.tenant_id = $1 AND e.id = $2`,
        [context.tenantId, employeeId],
      );
      const employee = person.rows[0];
      if (!employee) throw new NotFoundException('employee not found');

      // The EFFECTIVE salary version: the one in force now.
      const version = await client.query(
        `SELECT id, structure_id, ctc_paisa, components, valid_from
           FROM employee_salary_versions
          WHERE tenant_id = $1 AND employee_id = $2 AND valid_to IS NULL
          ORDER BY valid_from DESC
          LIMIT 1`,
        [context.tenantId, employeeId],
      );
      const salary = version.rows[0];
      if (!salary) {
        throw new BadRequestException(
          'this employee has no salary version in force: an offer states the employer\'s actual compensation, ' +
            'and there is none to state',
        );
      }

      const structure = await client.query(
        `SELECT name FROM salary_structures WHERE tenant_id = $1 AND id = $2`,
        [context.tenantId, salary.structure_id],
      );
      // An employee may not have a work location yet (location_id NULL). Never
      // pass '' into a uuid comparison (that threw 22P02 / DB_22P02 400). Fall
      // back to the tenant's first legal entity so the company header still
      // carries the real legal entity name and address.
      let locationName = '';
      let companyRow:
        | {
            name?: string;
            address?: { lines?: unknown[] } | null;
            gstin?: string | null;
            pan?: string | null;
          }
        | undefined;
      if (employee.location_id) {
        const location = await client.query<{ location: string; entity_id: string | null }>(
          `SELECT l.name AS location, l.entity_id FROM work_locations l WHERE l.tenant_id = $1 AND l.id = $2`,
          [context.tenantId, employee.location_id],
        );
        locationName = location.rows[0]?.location ?? '';
        const entityId = location.rows[0]?.entity_id ?? null;
        if (entityId) {
          const entity = await client.query(
            `SELECT name, address, gstin, pan FROM legal_entities WHERE tenant_id = $1 AND id = $2`,
            [context.tenantId, entityId],
          );
          companyRow = entity.rows[0];
        }
      }
      if (!companyRow) {
        const fallback = await client.query(
          `SELECT name, address, gstin, pan FROM legal_entities WHERE tenant_id = $1 ORDER BY created_at LIMIT 1`,
          [context.tenantId],
        );
        companyRow = fallback.rows[0];
      }
      return {
        employee,
        salary,
        structureName: structure.rows[0]?.name ?? 'Salary structure',
        locationName,
        company: companyRow,
      };
    });

    const lines = this.compensationLines(assembled.salary.components);
    if (lines.length === 0) {
      throw new BadRequestException(
        'the salary version states no monthly amounts: there is no compensation to offer',
      );
    }

    const letterId = randomUUID();
    const issuedOn = new Date().toISOString().slice(0, 10);
    const content: OfferLetterContent = {
      kind: 'OFFER',
      letterNumber: `OFF-${issuedOn.replace(/-/g, '')}-${letterId.slice(0, 8).toUpperCase()}`,
      issuedOn,
      company: {
        name: assembled.company?.name ?? '',
        addressLines: Array.isArray(assembled.company?.address?.lines)
          ? (assembled.company.address.lines as string[])
          : [],
        gstin: assembled.company?.gstin ?? undefined,
        pan: assembled.company?.pan ?? undefined,
      },
      employee: {
        employeeCode: assembled.employee.employee_code,
        fullName: assembled.employee.full_name,
        designation: assembled.employee.designation ?? undefined,
        department: assembled.employee.department ?? undefined,
        location: assembled.locationName || undefined,
        dateOfJoining: assembled.employee.date_of_joining
          ? String(assembled.employee.date_of_joining)
          : undefined,
      },
      salary: {
        versionId: assembled.salary.id,
        structureName: assembled.structureName,
        validFrom: String(assembled.salary.valid_from),
        annualCtcPaise: String(assembled.salary.ctc_paisa),
        monthly: lines,
      },
      terms: [...DEFAULT_LETTER_TERMS],
    };

    const contentSha256 = contentDigest(content);
    const signature = letterSignature({
      contentSha256,
      signerId: context.userId,
      signerRole: this.signerRole(context),
      signedAt: new Date().toISOString(),
    });
    const bytes = await renderOfferLetterPdf(content, signature);
    const renderSha256 = createHash('sha256').update(bytes).digest('hex');
    const fileName = offerLetterFileName(content);

    // The bytes first, then the row: a letter with no row is a reconciliation
    // problem, and a row with no object is a lie.
    const stored = await this.store.put(
      context.tenantId,
      employeeId,
      letterId,
      bytes,
      'application/pdf',
    );

    // The provider is asked, and the noop answers NOT_SIGNED - which is the
    // truth: no provider is configured, so there is no digital signature.
    const outcome = await this.esign.sign({
      tenantId: context.tenantId,
      employeeId,
      letterId,
      document: { key: stored.key, sha256: renderSha256, contentType: 'application/pdf' },
      signerName: content.employee.fullName,
    });

    const row = await this.db.withTenant(context.tenantId, async (client) => {
      const inserted = await client.query(
        `INSERT INTO employee_letters
           (id, tenant_id, employee_id, kind, letter_number, salary_version_id, content, content_sha256,
            render_sha256, s3_key, file_name, size_bytes, status, signature_method, signature_digest,
            signature_signer_id, signature_signer_role, signature_signed_at, provider_id, provider_ref,
            generated_by)
         VALUES ($1,$2,$3,$4,$5,$6,$7::jsonb,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20,$21)
         RETURNING id, tenant_id, employee_id, kind, letter_number, salary_version_id, content_sha256,
                   render_sha256, s3_key, file_name, size_bytes, status, signature_method, signature_digest,
                   signature_signer_id, signature_signer_role, signature_signed_at, provider_id, provider_ref,
                   generated_by, generated_at, accepted_at, created_at`,
        [
          letterId,
          context.tenantId,
          employeeId,
          content.kind,
          content.letterNumber,
          assembled.salary.id,
          JSON.stringify(content),
          contentSha256,
          renderSha256,
          stored.key,
          fileName,
          stored.sizeBytes,
          outcome.status === 'SIGNED' ? 'ESIGNED' : 'GENERATED',
          signature.method,
          signature.digest,
          context.userId,
          signature.signerRole,
          signature.signedAt,
          outcome.status === 'SIGNED' ? outcome.providerId : null,
          outcome.status === 'SIGNED' ? outcome.providerRef : null,
          context.userId,
        ],
      );
      await writeAuditLog(client, {
        tenantId: context.tenantId,
        actorId: context.userId,
        action: 'letter.generated',
        entity: 'employee_letter',
        entityId: letterId,
        after: {
          kind: content.kind,
          letterNumber: content.letterNumber,
          salaryVersionId: assembled.salary.id,
          contentSha256,
          renderSha256,
          signatureMethod: signature.method,
          signatureDigest: signature.digest,
          // The provider's answer, and what it means: a tamper-evident
          // record and NOT a digital signature.
          esignStatus: outcome.status,
          esignProvider: outcome.status === 'NOT_SIGNED' ? null : this.esign.providerId,
          signatureLabel: signature.label,
        },
      });
      return inserted.rows[0];
    });

    return this.present(row, content);
  }

  /** The letters of one employee. */
  async list(context: TenantContext, employeeId: string): Promise<any[]> {
    return this.db.withTenant(context.tenantId, async (client) => {
      const r = await client.query(
        `SELECT id, tenant_id, employee_id, kind, letter_number, salary_version_id, content_sha256,
                render_sha256, s3_key, file_name, size_bytes, status, signature_method, signature_digest,
                signature_signer_id, signature_signer_role, signature_signed_at, provider_id, provider_ref,
                generated_by, generated_at, accepted_at, created_at
           FROM employee_letters
          WHERE tenant_id = $1 AND employee_id = $2
          ORDER BY generated_at DESC`,
        [context.tenantId, employeeId],
      );
      return r.rows.map((row) => this.present(row));
    });
  }

  /** One letter, by id. */
  async get(context: TenantContext, letterId: string): Promise<any> {
    const row = await this.db.withTenant(context.tenantId, async (client) => {
      const r = await client.query(
        `SELECT id, tenant_id, employee_id, kind, letter_number, salary_version_id, content, content_sha256,
                render_sha256, s3_key, file_name, size_bytes, status, signature_method, signature_digest,
                signature_signer_id, signature_signer_role, signature_signed_at, provider_id, provider_ref,
                generated_by, generated_at, accepted_at, created_at
           FROM employee_letters
          WHERE tenant_id = $1 AND id = $2`,
        [context.tenantId, letterId],
      );
      return r.rows[0];
    });
    if (!row) throw new NotFoundException('letter not found');
    return this.present(row);
  }

  /** The bytes of a letter, and the audit row that says who read them. */
  async download(
    context: TenantContext,
    letterId: string,
    scope: 'TENANT' | 'EMPLOYEE' = 'TENANT',
    employeeId?: string,
  ): Promise<{ body: Buffer; contentType: string; fileName: string }> {
    const row = await this.readRow(context, letterId, scope, employeeId);
    if (!row.s3_key) throw new NotFoundException('letter not found');
    const object = await this.store.get(context.tenantId, row.s3_key);
    await this.db.withTenant(context.tenantId, async (client) => {
      await writeAuditLog(client, {
        tenantId: context.tenantId,
        actorId: context.userId,
        action: 'letter.downloaded',
        entity: 'employee_letter',
        entityId: letterId,
        after: { letterNumber: row.letter_number, sha256: row.render_sha256 },
      });
    });
    return {
      body: object.body,
      contentType: object.contentType ?? 'application/pdf',
      fileName: row.file_name ?? 'letter.pdf',
    };
  }

  /**
   * IS THE LETTER STILL THE LETTER IT WAS?
   *
   * Three checks, and the letter passes only if all three do:
   *
   *   1. the content's digest is the stored digest - the substance has not
   *      been edited;
   *   2. the signature describes that digest, that signer and that moment -
   *      the record has not been edited;
   *   3. rendering the content again produces the stored render digest - the
   *      bytes that were stored are the bytes of this content.
   *
   * A letter that was changed fails at least one of them, and the answer
   * says which.
   */
  async verify(context: TenantContext, letterId: string): Promise<any> {
    const row = await this.get(context, letterId);
    const content = row.content as OfferLetterContent;
    const recomputedContent = contentDigest(content);
    const contentValid = recomputedContent === row.contentSha256;
    // The signature is verified against the CONTENT AS IT STANDS, not
    // against the digest that was stored with it. A letter whose content was
    // changed therefore fails this check too, and not only the digest
    // check: the record no longer describes what the letter says.
    const signatureValid = verifyLetterSignature(
      {
        contentSha256: recomputedContent,
        signerId: row.signatureSignerId,
        signerRole: row.signatureSignerRole,
        signedAt: row.signatureSignedAt,
      },
      row.signatureDigest,
    );
    let renderValid = false;
    try {
      const signature = letterSignature({
        contentSha256: row.contentSha256,
        signerId: row.signatureSignerId,
        signerRole: row.signatureSignerRole,
        signedAt: row.signatureSignedAt,
      });
      const bytes = await renderOfferLetterPdf(content, signature);
      renderValid = createHash('sha256').update(bytes).digest('hex') === row.renderSha256;
    } catch {
      renderValid = false;
    }
    return {
      letterId: row.id,
      letterNumber: row.letterNumber,
      ok: contentValid && signatureValid && renderValid,
      contentValid,
      signatureValid,
      renderValid,
      checks: {
        content: 'the digest of the stored content matches the stored content digest',
        signature: 'the signature describes the content, the signer and the moment',
        render: 'rendering the content again produces the stored bytes',
      },
      signature: {
        method: row.signatureMethod,
        label: row.signatureLabel,
        disclaimer: row.signatureDisclaimer,
        digest: row.signatureDigest,
        contentSha256: row.contentSha256,
        signerId: row.signatureSignerId,
        signerRole: row.signatureSignerRole,
        signedAt: row.signatureSignedAt,
      },
      // The honest description of what this is, in words.
      statement:
        'This letter carries a tamper-evident record of its content. It is not a digital signature ' +
        'under the Information Technology Act, 2000, and no licensed signing provider took part in it.',
    };
  }

  /**
   * The employee's acceptance.
   *
   * It is an ACCEPTANCE, not a signature: the record says who accepted, what
   * they typed, which bytes they accepted and when (design §5(e)). The
   * status moves to ACKNOWLEDGED, and the audit action is `letter.accepted`
   * and never `letter.signed`.
   */
  async accept(
    context: TenantContext,
    employeeId: string,
    letterId: string,
    signerName: string,
  ): Promise<any> {
    const name = String(signerName ?? '').trim();
    if (name.length === 0) {
      throw new BadRequestException('the name you accept under is required');
    }
    return this.db.withSelf(context.tenantId, employeeId, async (client) => {
      const letter = await client.query(
        `SELECT id, letter_number, employee_id, render_sha256, status
           FROM employee_letters
          WHERE tenant_id = $1 AND id = $2 AND employee_id = $3`,
        [context.tenantId, letterId, employeeId],
      );
      if (letter.rows.length === 0) throw new NotFoundException('letter not found');
      const row = letter.rows[0];

      await client.query(
        `INSERT INTO letter_acceptances
           (tenant_id, letter_id, employee_id, actor_user_id, signer_name, letter_sha256)
         VALUES ($1,$2,$3,$4,$5,$6)`,
        [context.tenantId, letterId, employeeId, context.userId, name, row.render_sha256],
      );
      await client.query(
        `UPDATE employee_letters
            SET status = 'ACKNOWLEDGED', accepted_at = now()
          WHERE tenant_id = $1 AND id = $2`,
        [context.tenantId, letterId],
      );
      await writeAuditLog(client, {
        tenantId: context.tenantId,
        actorId: context.userId,
        action: 'letter.accepted',
        entity: 'employee_letter',
        entityId: letterId,
        after: {
          letterNumber: row.letter_number,
          signerName: name,
          letterSha256: row.render_sha256,
          // The wording, so the trail never says more than it should.
          statement: 'electronic acceptance - not a digital signature',
        },
      });
      return {
        letterId,
        status: 'ACKNOWLEDGED',
        signerName: name,
        letterSha256: row.render_sha256,
        acceptedAt: new Date().toISOString(),
        label: 'Electronic acceptance - not a digital signature',
      };
    });
  }

  /** The acceptances of one letter. */
  async acceptances(context: TenantContext, letterId: string): Promise<any[]> {
    return this.db.withTenant(context.tenantId, async (client) => {
      const r = await client.query(
        `SELECT id, letter_id, employee_id, actor_user_id, signer_name, letter_sha256, accepted_at, request_id
           FROM letter_acceptances
          WHERE tenant_id = $1 AND letter_id = $2
          ORDER BY accepted_at DESC`,
        [context.tenantId, letterId],
      );
      return r.rows.map((row) => ({
        id: row.id,
        letterId: row.letter_id,
        employeeId: row.employee_id,
        actorUserId: row.actor_user_id,
        signerName: row.signer_name,
        letterSha256: row.letter_sha256,
        acceptedAt: row.accepted_at,
        requestId: row.request_id ?? null,
        label: 'Electronic acceptance - not a digital signature',
      }));
    });
  }

  // ── helpers ─────────────────────────────────────────────────────────────

  /**
   * The compensation lines, from the salary version's own components.
   *
   * The salary version carries the structure's components AND the monthly
   * amount of each. A component with no stated amount is not printed: the
   * letter states amounts, and it will not invent a zero.
   */
  private compensationLines(components: unknown): OfferLetterLine[] {
    const parsed = (components ?? {}) as {
      components?: Array<{ code?: string; name?: string; label?: string; kind?: string }>;
      monthly?: Record<string, string>;
    };
    const defs = Array.isArray(parsed.components) ? parsed.components : [];
    const monthly = parsed.monthly ?? {};
    const lines: OfferLetterLine[] = [];
    for (const def of defs) {
      const code = String(def?.code ?? '').trim();
      if (!code) continue;
      const amount = monthly[code];
      if (amount === undefined || amount === null) continue;
      const text = String(amount).trim();
      if (!/^-?\d+$/.test(text)) continue;
      lines.push({
        code,
        label: String(def?.name ?? def?.label ?? code),
        kind: String(def?.kind ?? 'EARNING'),
        amountPaise: text,
      });
    }
    return lines;
  }

  /** The role the signer acted as: the strongest payroll role they hold. */
  private signerRole(context: TenantContext): string {
    for (const role of ['payroll.approve', 'payroll.run', 'hr.write', 'hr.view']) {
      if (context.roles.includes(role)) return role;
    }
    return 'tenant-user';
  }

  /** A letter row, in the self scope or the tenant scope. */
  private async readRow(
    context: TenantContext,
    letterId: string,
    scope: 'TENANT' | 'EMPLOYEE',
    employeeId?: string,
  ): Promise<any> {
    const sql = `SELECT id, tenant_id, employee_id, kind, letter_number, salary_version_id, content,
                        content_sha256, render_sha256, s3_key, file_name, size_bytes, status,
                        signature_method, signature_digest, signature_signer_id, signature_signer_role,
                        signature_signed_at, provider_id, provider_ref, generated_by, generated_at,
                        accepted_at, created_at
                   FROM employee_letters
                  WHERE tenant_id = $1 AND id = $2${scope === 'EMPLOYEE' ? ' AND employee_id = $3' : ''}`;
    const params: unknown[] =
      scope === 'EMPLOYEE' ? [context.tenantId, letterId, employeeId] : [context.tenantId, letterId];
    const run = async (client: pg.PoolClient) => {
      const r = await client.query(sql, params);
      return r.rows[0];
    };
    const row =
      scope === 'EMPLOYEE' && employeeId
        ? await this.db.withSelf(context.tenantId, employeeId, run)
        : await this.db.withTenant(context.tenantId, run);
    if (!row) throw new NotFoundException('letter not found');
    return row;
  }

  /** What a letter row looks like on the way out. */
  private present(row: any, content?: OfferLetterContent): any {
    if (!row) return row;
    return {
      id: row.id,
      tenantId: row.tenant_id,
      employeeId: row.employee_id,
      kind: row.kind,
      letterNumber: row.letter_number,
      salaryVersionId: row.salary_version_id ?? null,
      content: row.content ?? content ?? null,
      contentSha256: row.content_sha256,
      renderSha256: row.render_sha256,
      objectKey: row.s3_key ?? null,
      fileName: row.file_name ?? null,
      sizeBytes: row.size_bytes === null || row.size_bytes === undefined ? null : String(row.size_bytes),
      status: row.status,
      // THE SIGNATURE, described exactly as it is.
      signatureMethod: row.signature_method,
      signatureDigest: row.signature_digest,
      signatureSignerId: row.signature_signer_id,
      signatureSignerRole: row.signature_signer_role,
      // The moment, as the instant it was: the signature is computed over
      // an ISO-8601 string, and the verification recomputes it from this
      // exact text.
      signatureSignedAt: this.instant(row.signature_signed_at),
      signatureLabel: 'Electronically signed - tamper-evident record',
      signatureDisclaimer:
        'This is a tamper-evident digest of the document content, not a signature in the sense of the ' +
        'Information Technology Act, 2000. No licensed signing provider took part in it, and it is not ' +
        'attributable to the employee as a signature would be.',
      // The provider, when there is one. There is none today.
      providerId: row.provider_id ?? null,
      providerRef: row.provider_ref ?? null,
      generatedBy: row.generated_by ?? null,
      generatedAt: this.instant(row.generated_at),
      acceptedAt: this.instant(row.accepted_at),
    };
  }

  /**
   * An instant, as the ISO-8601 text the signature is computed over.
   *
   * The database keeps a `timestamptz`, which comes back as a Date and
   * prints in the server's own format. The signature was computed over an
   * ISO-8601 string, so the verification must use the same text - or it
   * would be comparing two different moments.
   */
  private instant(value: unknown): string | null {
    if (value === null || value === undefined) return null;
    if (value instanceof Date) return value.toISOString();
    const text = String(value);
    const parsed = new Date(text);
    return Number.isNaN(parsed.getTime()) ? text : parsed.toISOString();
  }
}
