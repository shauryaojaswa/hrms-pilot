/**
 * THE TAX CERTIFICATE, BUILT FROM THE TDS LEDGER.
 *
 * WHERE THE FIGURES COME FROM
 *
 * The TDS ledger (`tds_ledger`) is the record of what was deducted, period by
 * period, for an employee and a financial year. It is the source of truth for
 * this certificate, and it is read first.
 *
 * The payroll runner writes the ledger now (`writeTdsLedgerForResult` in
 * `@hrms/payroll-runner`, in the same transaction as the run's lines and
 * statements). A certificate for a year whose ledger is still empty - a year
 * computed before the writer existed, or a hand-seeded test row - would be a
 * blank document, and a blank document that looks official is worse than no
 * document at all.
 *
 * So the certificate falls back to the OTHER record of the same deduction -
 * the `TDS` line of each payroll run - and SAYS which one it used:
 *
 *   `TDS_LEDGER`        the ledger covered the year.
 *   `PAYROLL_RUN_LINES` the ledger held no rows for the year, and the
 *                       figures are the TDS the payroll runs deducted.
 *
 * The sentence travels into the document, into the API answer and into the
 * screen. A reader can always tell what they are holding.
 *
 * THE FORM IS NOT RE-DERIVED HERE
 *
 * Which form this is - Form 16 under section 192, or Form 130 under section
 * 392(1) of the Income-tax Act 2025 - is decided by
 * `apps/api/src/exports/tds-form.ts`, the one place that knows the answer.
 * This service asks it.
 */
import { Inject, Injectable, NotFoundException } from '@nestjs/common';
import type pg from 'pg';
import { DatabaseService } from '../db/database.service.js';
import { writeAuditLog } from '../audit/audit-log.js';
import { decryptIdentifier } from '../common/crypto.js';
import { addressLines } from '../employees/employees.validation.js';
import type { TenantContext } from '../tenancy/tenant-context.js';
import { tdsFormForFinancialYear } from '../exports/tds-form.js';
import { financialYearBounds } from './tds-declaration.validation.js';
import {
  CERTIFICATE_SIGNATURE_DISCLAIMER,
  CERTIFICATE_SIGNATURE_LABEL,
  certificateDigest,
  computeCertificateSignature,
  type CertificateSignatureProvider,
  NoopCertificateSignatureProvider,
} from './form16-signature.js';
import {
  form16FileName,
  renderForm16Html,
  renderForm16Pdf,
  type Form16Claim,
  type Form16FileFormat,
  type Form16Model,
  type Form16Quarter,
} from './form16.model.js';

/** The key the issuer's record of a certificate is stored under. */
const ISSUED_KEY = 'tds.form16.issued';

const QUARTERS: ReadonlyArray<{ label: string; months: number[] }> = [
  { label: 'Q1 (Apr - Jun)', months: [4, 5, 6] },
  { label: 'Q2 (Jul - Sep)', months: [7, 8, 9] },
  { label: 'Q3 (Oct - Dec)', months: [10, 11, 12] },
  { label: 'Q4 (Jan - Mar)', months: [1, 2, 3] },
];

const CLAIM_LABELS: ReadonlyArray<[string, string]> = [
  ['LTA', 'Leave travel allowance'],
  ['GIFT', 'Gift exemption'],
  ['MEDICAL_REIMBURSEMENT', 'Medical reimbursement'],
  ['FOOD', 'Food'],
  ['UNIFORM', 'Uniform'],
  ['HOSTEL', 'Hostel'],
  ['CHILDREN_EDUCATION', 'Children education'],
  ['TRANSPORT_DISABLED', 'Transport (disabled)'],
];

const SECTION_LABELS: ReadonlyArray<[string, string]> = [
  ['80C', 'Section 80C'],
  ['80D', 'Section 80D'],
  ['80CCD1B', 'Section 80CCD(1B) - additional NPS'],
  ['80G', 'Section 80G - donations'],
  ['80TTA', 'Section 80TTA - savings interest'],
  ['80E', 'Section 80E - education loan interest'],
  ['80GG', 'Section 80GG - rent'],
];

interface LedgerRow {
  period_id: string;
  year: number;
  month: number;
  salary_paise: string;
  taxable_paise: string | null;
  tax_paise: string;
}

interface IssuedRecord {
  signerId: string;
  signerName: string | null;
  signerRole: string | null;
  signedAt: string;
  contentSha256: string;
  signature: string;
}

@Injectable()
export class Form16Service {
  private readonly provider: CertificateSignatureProvider = new NoopCertificateSignatureProvider();

  // Explicit @Inject: esbuild emits no design:paramtypes metadata.
  constructor(@Inject(DatabaseService) private readonly db: DatabaseService) {}

  /**
   * The certificate for one employee and one financial year.
   *
   * The figures are the employer's, and the employee's declaration is the
   * employee's: Part A carries what was declared, Part B what was deducted.
   * Neither is invented here - both are read.
   */
  async build(
    context: TenantContext,
    employeeId: string,
    financialYear: string,
  ): Promise<Form16Model> {
    const spec = tdsFormForFinancialYear(financialYear);
    const bounds = financialYearBounds(financialYear);

    return this.db.withTenant(context.tenantId, async (client) => {
      const employee = await client.query<{
        id: string;
        employee_code: string;
        full_name: string;
        pan: string | null;
        address: unknown;
        date_of_joining: string | null;
        designation: string | null;
        entity_name: string | null;
        entity_pan: string | null;
        entity_gstin: string | null;
        entity_tan: string | null;
        entity_address: { lines?: string[] } | null;
        tenant_name: string;
      }>(
        `SELECT e.id, e.employee_code, e.full_name, e.pan, e.address, e.date_of_joining,
                d.name AS designation,
                le.name AS entity_name, le.pan AS entity_pan, le.gstin AS entity_gstin,
                le.tan AS entity_tan,
                le.address AS entity_address,
                t.name AS tenant_name
           FROM employees e
           JOIN work_locations w ON w.tenant_id = e.tenant_id AND w.id = e.location_id
           JOIN legal_entities le ON le.tenant_id = w.tenant_id AND le.id = w.entity_id
           LEFT JOIN designations d ON d.tenant_id = e.tenant_id AND d.id = e.designation_id
           JOIN tenants t ON t.id = e.tenant_id
          WHERE e.tenant_id = $1 AND e.id = $2`,
        [context.tenantId, employeeId],
      );
      const person = employee.rows[0];
      if (!person) throw new NotFoundException('employee not found');

      const declaration = await client.query<{
        id: string;
        regime: string;
        annual_claims: Record<string, string>;
        deductions: Record<string, string>;
        hra_monthly_rent_paisa: string | null;
        hra_city: string | null;
        children_count: number;
        previous_employer_income_paisa: string;
        previous_employer_tds_paisa: string;
        annual_employer_nps_paisa: string;
        valid_from: string;
        recorded_at: Date;
      }>(
        `SELECT id, regime, annual_claims, deductions, hra_monthly_rent_paisa, hra_city,
                children_count, previous_employer_income_paisa, previous_employer_tds_paisa,
                annual_employer_nps_paisa, valid_from, recorded_at
           FROM tds_declarations
          WHERE tenant_id = $1 AND employee_id = $2 AND financial_year = $3
            AND recorded_until IS NULL
          ORDER BY valid_from DESC, recorded_at DESC
          LIMIT 1`,
        [context.tenantId, employeeId, financialYear],
      );
      const declared = declaration.rows[0] ?? null;

      const ledger = await this.readLedger(client, context.tenantId, employeeId, financialYear, bounds);
      const issued = await this.readIssued(client, context.tenantId, employeeId, financialYear);

      const quarters = this.toQuarters(ledger.rows);
      const totalSalary = ledger.rows.reduce((sum, row) => sum + BigInt(row.salary_paise), 0n);
      const totalTds = ledger.rows.reduce((sum, row) => sum + BigInt(row.tax_paise), 0n);
      const taxable =
        ledger.rows.length === 0
          ? null
          : (ledger.rows[ledger.rows.length - 1]!.taxable_paise ?? null);

      const claims: Form16Claim[] = [];
      for (const [kind, label] of CLAIM_LABELS) {
        const amount = declared?.annual_claims?.[kind];
        if (amount !== undefined) claims.push({ label, paise: String(amount) });
      }
      for (const [section, label] of SECTION_LABELS) {
        const amount = declared?.deductions?.[section];
        if (amount !== undefined) claims.push({ label, paise: String(amount) });
      }

      const model: Form16Model = {
        formNumber: spec.incomeTaxAct2025 ? '130' : '16',
        formLabel: spec.incomeTaxAct2025 ? 'Form 130' : 'Form 16',
        statute: spec.act,
        section: spec.section,
        financialYear,
        periodFrom: bounds.start,
        periodTo: bounds.end,
        generatedOn: new Date().toISOString().slice(0, 10),
        employer: {
          name: person.tenant_name,
          entityName: person.entity_name,
          addressLines: Array.isArray(person.entity_address?.lines)
            ? (person.entity_address!.lines as string[])
            : [],
          pan: person.entity_pan,
          // The employer's TAN, from the column 0070 added. Null when the
          // tenant has not recorded it, and the certificate then says "Not
          // recorded" rather than printing an empty box.
          tan: person.entity_tan,
          gstin: person.entity_gstin,
        },
        employee: {
          employeeCode: person.employee_code,
          fullName: person.full_name,
          pan: decryptIdentifier(person.pan),
          // The address the employee gave, as printed lines - from its own
          // column, not from the retired `personal` bag.
          addressLines: addressLines(person.address),
          dateOfJoining: person.date_of_joining,
          designation: person.designation,
        },
        declaration: {
          present: declared !== null,
          regime: declared?.regime ?? null,
          regimeLabel: declared?.regime === 'OLD' ? 'Old tax regime' : 'New tax regime',
          declaredOn: declared
            ? declared.recorded_at instanceof Date
              ? declared.recorded_at.toISOString().slice(0, 10)
              : String(declared.recorded_at).slice(0, 10)
            : null,
          validFrom: declared ? String(declared.valid_from) : null,
          childrenCount: declared?.children_count ?? 0,
          hraMonthlyRentPaise:
            declared?.hra_monthly_rent_paisa === null || declared?.hra_monthly_rent_paisa === undefined
              ? null
              : String(declared.hra_monthly_rent_paisa),
          hraCity: declared?.hra_city ?? null,
          claims,
          previousEmployerIncomePaise: String(declared?.previous_employer_income_paisa ?? '0'),
          previousEmployerTdsPaise: String(declared?.previous_employer_tds_paisa ?? '0'),
          employerNpsPaise: String(declared?.annual_employer_nps_paisa ?? '0'),
        },
        quarters,
        totals: { salaryPaise: totalSalary.toString(), tdsPaise: totalTds.toString() },
        taxableIncomePaise: taxable,
        ledger: {
          source: ledger.source,
          periods: ledger.rows.length,
          note: ledger.note,
        },
        signature: {
          status: 'NOT_SIGNED',
          providerId: this.provider.providerId,
          label: CERTIFICATE_SIGNATURE_LABEL,
          disclaimer: CERTIFICATE_SIGNATURE_DISCLAIMER,
          signerName: issued?.signerName ?? null,
          signerRole: issued?.signerRole ?? null,
          signedAt: issued?.signedAt ?? null,
          digest: issued?.signature ?? null,
        },
        verification: {
          status: 'UNVERIFIED',
          note:
            'This layout has never been validated against the Income Tax Department portal, and no ' +
            'FVU validation has been run over this statutory family. Check it before you file it or ' +
            'give it to an employee as a final certificate.',
        },
      };
      return model;
    });
  }

  /**
   * The certificate as a FILE.
   *
   * The name carries the form and the year, so a file kept in a folder is
   * still identifiable a year later.
   */
  async file(
    context: TenantContext,
    employeeId: string,
    financialYear: string,
    format: Form16FileFormat = 'html',
  ): Promise<{ fileName: string; contentType: string; body: string | Buffer }> {
    const model = await this.build(context, employeeId, financialYear);
    if (format === 'pdf') {
      return {
        fileName: form16FileName(model, 'pdf'),
        contentType: 'application/pdf',
        body: await renderForm16Pdf(model),
      };
    }
    return {
      fileName: form16FileName(model, 'html'),
      contentType: 'text/html; charset=utf-8',
      body: renderForm16Html(model),
    };
  }

  /**
   * ISSUE the certificate: record who signed it.
   *
   * The record is the issuer's name, the moment, the digest of the content
   * and the signature over that digest. It is NOT a signature - the printed
   * block says so - but it is tamper-evident and it is audited in the same
   * transaction as the record it describes.
   */
  async issue(
    context: TenantContext,
    employeeId: string,
    financialYear: string,
  ): Promise<Form16Model> {
    const model = await this.build(context, employeeId, financialYear);
    const contentSha256 = certificateDigest(this.digestContent(model));
    const signedAt = new Date().toISOString();
    const signerName = await this.userName(context, context.userId);
    const signerRole = context.roles.join(', ');
    const signature = computeCertificateSignature({
      contentSha256,
      signerId: context.userId,
      signerRole,
      signedAt,
    });

    const record: IssuedRecord = {
      signerId: context.userId,
      signerName,
      signerRole,
      signedAt,
      contentSha256,
      signature,
    };

    await this.db.withTenant(context.tenantId, async (client) => {
      const key = `${ISSUED_KEY}.${employeeId}.${financialYear}`;
      await client.query(
        `UPDATE tenant_settings
            SET valid_to = CASE WHEN valid_from < current_date THEN current_date - 1 ELSE current_date END,
                recorded_until = now()
          WHERE tenant_id = $1 AND key = $2 AND recorded_until IS NULL AND valid_to IS NULL`,
        [context.tenantId, key],
      );
      await client.query(
        `INSERT INTO tenant_settings (tenant_id, key, value, valid_from, recorded_at, created_by)
         VALUES ($1, $2, $3::jsonb, current_date, clock_timestamp(), $4)`,
        [context.tenantId, key, JSON.stringify(record), context.userId],
      );
      await writeAuditLog(client, {
        tenantId: context.tenantId,
        actorId: context.userId,
        action: 'tds.form16.issued',
        entity: 'tds_form16',
        entityId: `${employeeId}:${financialYear}`,
        after: {
          employeeId,
          financialYear,
          form: model.formLabel,
          signerId: context.userId,
          signerName,
          signedAt,
          contentSha256,
          signature,
          providerId: this.provider.providerId,
        },
      });
    });

    return {
      ...model,
      signature: {
        ...model.signature,
        signerName,
        signerRole,
        signedAt,
        digest: signature,
      },
    };
  }

  /**
   * The content the digest covers: the figures and the names, and NOT the
   * digest itself.
   */
  private digestContent(model: Form16Model): unknown {
    return {
      form: model.formLabel,
      financialYear: model.financialYear,
      period: [model.periodFrom, model.periodTo],
      employer: { name: model.employer.name, pan: model.employer.pan },
      employee: { code: model.employee.employeeCode, name: model.employee.fullName, pan: model.employee.pan },
      declaration: model.declaration,
      quarters: model.quarters,
      totals: model.totals,
      taxableIncomePaise: model.taxableIncomePaise,
    };
  }

  /**
   * The TDS of the year, period by period.
   *
   * The ledger first; the payroll runs for the periods it does not cover.
   */
  private async readLedger(
    client: pg.PoolClient,
    tenantId: string,
    employeeId: string,
    financialYear: string,
    bounds: { start: string; end: string },
  ): Promise<{ rows: LedgerRow[]; source: 'TDS_LEDGER' | 'PAYROLL_RUN_LINES'; note: string }> {
    const ledger = await client.query<{
      period_id: string;
      year: number;
      month: number;
      taxable_paise: string;
      tax_paise: string;
    }>(
      `SELECT l.period_id, p.year, p.month,
              l.taxable_paisa::text AS taxable_paise,
              l.tax_paisa::text AS tax_paise
         FROM tds_ledger l
         JOIN payroll_runs r ON r.tenant_id = l.tenant_id AND r.id = l.run_id
         JOIN payroll_periods p ON p.tenant_id = l.tenant_id AND p.id = l.period_id
        WHERE l.tenant_id = $1 AND l.employee_id = $2 AND l.fy = $3
          AND r.status NOT IN ('VOIDED', 'SUPERSEDED')
        ORDER BY p.year, p.month, r.created_at DESC, l.id DESC`,
      [tenantId, employeeId, financialYear],
    );

    // One period, ONE figure - the same rule the payroll-run fallback applies:
    // a month that was run twice (a recompute) keeps the latest run's ledger
    // entry and the earlier row is not added on top of it.
    const ledgerRows: LedgerRow[] = [];
    const ledgerSeen = new Set<string>();
    for (const row of ledger.rows) {
      if (ledgerSeen.has(row.period_id)) continue;
      ledgerSeen.add(row.period_id);
      ledgerRows.push({
        period_id: row.period_id,
        year: row.year,
        month: row.month,
        salary_paise: '0',
        taxable_paise: row.taxable_paise,
        tax_paise: row.tax_paise,
      });
    }

    if (ledgerRows.length > 0) {
      const salary = await this.salaryByPeriod(client, tenantId, employeeId);
      const rows: LedgerRow[] = ledgerRows.map((row) => ({
        ...row,
        salary_paise: salary.get(row.period_id) ?? '0',
      }));
      return {
        rows,
        source: 'TDS_LEDGER',
        note:
          `Figures are the ${rows.length} monthly entries the TDS ledger holds for ${financialYear} ` +
          '(one per period; a recomputed period keeps its latest run). ' +
          'The salary column is the gross pay of the matching payroll period.',
      };
    }

    const lines = await client.query<{
      period_id: string;
      year: number;
      month: number;
      gross_paisa: string;
      amount_paisa: string;
      trace: unknown;
    }>(
      `SELECT p.id AS period_id, p.year, p.month,
              s.gross_paisa::text AS gross_paisa,
              l.amount_paisa::text AS amount_paisa,
              l.trace
         FROM payroll_lines l
         JOIN payroll_runs r ON r.tenant_id = l.tenant_id AND r.id = l.run_id
         JOIN payroll_periods p ON p.tenant_id = r.tenant_id AND p.id = r.period_id
         JOIN payroll_statements s
           ON s.tenant_id = l.tenant_id AND s.run_id = l.run_id AND s.employee_id = l.employee_id
        WHERE l.tenant_id = $1 AND l.employee_id = $2 AND l.component_code = 'TDS'
          AND p.start_date >= $3::date AND p.start_date <= $4::date
          AND r.status NOT IN ('VOIDED', 'SUPERSEDED')
        ORDER BY p.year, p.month, r.created_at DESC`,
      [tenantId, employeeId, bounds.start, bounds.end],
    );

    // One period, ONE figure: a month that was run twice keeps the latest
    // run's TDS, and the earlier one is not added on top of it.
    const rows: LedgerRow[] = [];
    const seen = new Set<string>();
    for (const row of lines.rows) {
      if (seen.has(row.period_id)) continue;
      seen.add(row.period_id);
      rows.push({
        period_id: row.period_id,
        year: row.year,
        month: row.month,
        salary_paise: row.gross_paisa,
        taxable_paise: this.taxableFromTrace(row.trace),
        tax_paise: row.amount_paisa,
      });
    }

    return {
      rows,
      source: 'PAYROLL_RUN_LINES',
      note:
        rows.length === 0
          ? `No TDS has been recorded for ${financialYear}: the TDS ledger holds no entry for it and ` +
            'no payroll run deducted TDS in it.'
          : `The TDS ledger holds no entry for ${financialYear}. These figures are the TDS the ` +
            `${rows.length} payroll run(s) deducted in that year, read from their TDS lines.`,
    };
  }

  /** The gross pay of each period, so the salary column has a source. */
  private async salaryByPeriod(
    client: pg.PoolClient,
    tenantId: string,
    employeeId: string,
  ): Promise<Map<string, string>> {
    const { rows } = await client.query<{ period_id: string; gross_paisa: string }>(
      `SELECT p.id AS period_id, s.gross_paisa::text AS gross_paisa
         FROM payroll_statements s
         JOIN payroll_runs r ON r.tenant_id = s.tenant_id AND r.id = s.run_id
         JOIN payroll_periods p ON p.tenant_id = r.tenant_id AND p.id = r.period_id
        WHERE s.tenant_id = $1 AND s.employee_id = $2
          AND r.status NOT IN ('VOIDED', 'SUPERSEDED')
        ORDER BY p.year, p.month, r.created_at DESC`,
      [tenantId, employeeId],
    );
    // A month that was run twice keeps the latest run's gross pay.
    const map = new Map<string, string>();
    for (const row of rows) {
      if (!map.has(row.period_id)) map.set(row.period_id, row.gross_paisa);
    }
    return map;
  }

  /** The taxable income the payroll projected, from the TDS line's own trace. */
  private taxableFromTrace(trace: unknown): string | null {
    const record = (value: unknown): Record<string, unknown> | null =>
      value !== null && typeof value === 'object' && !Array.isArray(value)
        ? (value as Record<string, unknown>)
        : null;
    const inputs = record(record(trace)?.['inputs']);
    const taxable = inputs?.['taxableIncomePaise'];
    if (typeof taxable !== 'string' || !/^\d+$/.test(taxable)) return null;
    return taxable;
  }

  /** The four quarters of the year, with what fell in each. */
  private toQuarters(rows: readonly LedgerRow[]): Form16Quarter[] {
    return QUARTERS.map((quarter) => {
      const inQuarter = rows.filter((row) => quarter.months.includes(row.month));
      const salary = inQuarter.reduce((sum, row) => sum + BigInt(row.salary_paise), 0n);
      const tds = inQuarter.reduce((sum, row) => sum + BigInt(row.tax_paise), 0n);
      const taxable = inQuarter.length === 0 ? null : inQuarter[inQuarter.length - 1]!.taxable_paise;
      return {
        label: quarter.label,
        salaryPaise: salary.toString(),
        taxablePaise: taxable,
        tdsPaise: tds.toString(),
      };
    });
  }

  /** The issuer's record of a certificate, when there is one. */
  private async readIssued(
    client: pg.PoolClient,
    tenantId: string,
    employeeId: string,
    financialYear: string,
  ): Promise<IssuedRecord | null> {
    const { rows } = await client.query<{ value: IssuedRecord }>(
      `SELECT value
         FROM tenant_settings
        WHERE tenant_id = $1 AND key = $2
          AND recorded_until IS NULL AND valid_to IS NULL
          AND valid_from <= current_date
        ORDER BY recorded_at DESC
        LIMIT 1`,
      [tenantId, `${ISSUED_KEY}.${employeeId}.${financialYear}`],
    );
    return rows[0]?.value ?? null;
  }

  private async userName(context: TenantContext, userId: string): Promise<string | null> {
    return this.db.withTenant(context.tenantId, async (client) => {
      const { rows } = await client.query<{ full_name: string | null }>(
        `SELECT full_name FROM users WHERE tenant_id = $1 AND id = $2`,
        [context.tenantId, userId],
      );
      return rows[0]?.full_name ?? null;
    });
  }
}
