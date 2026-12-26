/**
 * THE DOCUMENTS GATE, AS A PRE-FLIGHT FINDING (design §3.7 F7, master prompt B5).
 *
 * WHAT THIS IS
 *
 * The pre-flight report answers "what is wrong with the data before the month
 * is run". One of the answers is the DOCUMENTS gate: an employee whose
 * required documents are not all on file is a BLOCKER, because the payroll
 * would otherwise run on an incomplete record.
 *
 * The finding is called `DOCUMENTS_INCOMPLETE`, it names the employee and the
 * documents that are missing, and it says what to do about it.
 *
 * AN OVERRIDE IS NEVER SILENT
 *
 * When an audited override is in force, the finding does NOT disappear and it
 * does NOT become "passed". It stays, it names the override, and it is a
 * WARNING rather than a BLOCKER - because the payroll may proceed, but only
 * because somebody said so in writing, and the reader of the report has to
 * be able to see that (design §3.7: "the pre-flight shows the override as a
 * WARNING with its id, never as a resolved finding").
 *
 * WHY THE GATES ARE NOT RE-COMPUTED HERE
 *
 * The three gates are computed in ONE place - `computeGates` in the vault's
 * module - and this service calls that function with the rows it read. It
 * does not have its own idea of what "present" or "verified" means, so the
 * pre-flight and the checklist cannot disagree.
 *
 * THE SHAPE OF A FINDING
 *
 * The same shape the existing pre-flight report uses
 * (`employeeId`, `employeeCode`, `severity`, `code`, `message`, `action`),
 * plus the override's own facts, so this report can be merged into the
 * pre-flight service without reshaping anything.
 */
import { BadRequestException, Inject, Injectable } from '@nestjs/common';
import { DatabaseService } from '../db/database.service.js';
import { computeGates, type GateOverride } from '../documents/documents.service.js';
import { appliesToEmployee } from '../documents/document-types.js';
import type { TenantContext } from '../tenancy/tenant-context.js';
import { IDENTITY_VERIFIER } from '../verification/verification.module.js';
import type { IdentityVerifier } from '../verification/identity-verifier.js';
import { VERIFIED_RULE_PACKS } from '@hrms/payroll-engine';
import { loadTenantPolicyForDate } from '../payroll/payroll-policy.js';
import { esiApplicabilityForMonthly } from '../payroll/esi-applicability.js';
import { isApprenticeEmploymentType } from '../employees/employees.validation.js';

/** The finding code. The design names it (design §3.7). */
export const DOCUMENTS_INCOMPLETE = 'DOCUMENTS_INCOMPLETE';

const PERIOD_RE = /^\d{4}-\d{2}$/;

/** A finding, in the pre-flight report's own shape. */
export interface OnboardingFinding {
  employeeId: string | null;
  employeeCode: string | null;
  severity: 'BLOCKER' | 'WARNING';
  code: string;
  message: string;
  action: string;
  /** The override that excused it, when one did. */
  overrideId?: string | null;
  /** The document types that are missing. */
  missing?: string[];
  /** The employee, when the finding is about one. */
  employeeName?: string | null;
}

/** The first and the last day of a YYYY-MM month, as YYYY-MM-DD. */
function periodBounds(period: string): { start: string; end: string } {
  const parts = period.split('-').map(Number);
  const year = parts[0] as number;
  const month = parts[1] as number;
  const start = `${period}-01`;
  const lastDay = new Date(Date.UTC(year, month, 0)).getUTCDate();
  return { start, end: `${period}-${String(lastDay).padStart(2, '0')}` };
}

@Injectable()
export class OnboardingPreflightService {
  constructor(
    @Inject(DatabaseService) private readonly db: DatabaseService,
    @Inject(IDENTITY_VERIFIER) private readonly verifier: IdentityVerifier,
  ) {}

  /**
   * The DOCUMENTS_INCOMPLETE findings of the tenant.
   *
   * `period` is optional. With a period, only the employees who are in
   * service during it are considered - the same set the pre-flight report
   * looks at. Without one, every employee of the tenant is considered, which
   * is what an onboarding screen needs.
   *
   * `employeeId` is optional too: it narrows the report to one employee, so
   * a per-employee screen does not have to read the whole tenant.
   */
  async findings(
    context: TenantContext,
    period?: string,
    employeeId?: string,
  ): Promise<{
    period: string | null;
    summary: Record<string, unknown>;
    findings: OnboardingFinding[];
  }> {
    if (period !== undefined && period !== null && period !== '' && !PERIOD_RE.test(period)) {
      throw new BadRequestException('period must be YYYY-MM');
    }
    const bounds = period ? periodBounds(period) : null;

    return this.db.withTenant(context.tenantId, async (client) => {
      const params: unknown[] = [context.tenantId];
      let employeeSql = `SELECT id, employee_code, full_name, status, date_of_joining, date_of_exit, location_id, department_id, employment_type, statutory_flags
                           FROM employees
                          WHERE tenant_id = $1`;
      if (employeeId) {
        params.push(employeeId);
        employeeSql += ` AND id = $${params.length}`;
      }
      employeeSql += ` ORDER BY employee_code`;
      const employees = await client.query<{
        id: string;
        employee_code: string;
        full_name: string;
        status: string;
        date_of_joining: string | null;
        date_of_exit: string | null;
        location_id: string | null;
        department_id: string | null;
        employment_type: string | null;
        statutory_flags: Record<string, unknown> | null;
      }>(employeeSql, params);

      const requirements = await client.query<{
        document_type: string;
        label: string;
        required: boolean;
        applies_to: unknown;
      }>(
        `SELECT document_type, label, required, applies_to
           FROM document_requirements
          WHERE tenant_id = $1 AND active
          ORDER BY required DESC, document_type`,
        [context.tenantId],
      );

      const documents = await client.query<{
        employee_id: string;
        document_type: string;
        status: string;
        verification_status: string;
        provider_id: string | null;
        verified_at: string | null;
      }>(
        `SELECT employee_id, document_type, status, verification_status, provider_id, verified_at
           FROM employee_documents
          WHERE tenant_id = $1 AND status = 'UPLOADED'`,
        [context.tenantId],
      );

      const overrides = await client.query<{
        id: string;
        employee_id: string;
        actor_id: string;
        actor_name: string | null;
        actor_email: string | null;
        reason: string;
        created_at: Date;
        expires_at: Date | null;
      }>(
        // The grantor is joined by NAME. An override is the loudest surface in
        // the product - it is the sentence a payroll officer reads to decide
        // whether to proceed - and it named the person by UUID. A name the
        // reader cannot use is not a name.
        `SELECT o.id, o.employee_id, o.actor_id, o.reason, o.created_at, o.expires_at,
                u.full_name AS actor_name, u.email AS actor_email
           FROM onboarding_overrides o
           LEFT JOIN users u ON u.tenant_id = o.tenant_id AND u.id = o.actor_id
          WHERE o.tenant_id = $1
            AND o.revoked_at IS NULL
            AND (o.expires_at IS NULL OR o.expires_at > now())
          ORDER BY o.created_at DESC`,
        [context.tenantId],
      );

      const documentsByEmployee = new Map<string, any[]>();
      for (const row of documents.rows) {
        const list = documentsByEmployee.get(row.employee_id) ?? [];
        list.push(row);
        documentsByEmployee.set(row.employee_id, list);
      }
      const overrideByEmployee = new Map<string, (typeof overrides.rows)[number]>();
      for (const row of overrides.rows) {
        // The newest override for the employee is the one in force.
        if (!overrideByEmployee.has(row.employee_id)) overrideByEmployee.set(row.employee_id, row);
      }

      // ── ESI applicability (O9) ─────────────────────────────────────────
      // READ-ONLY: the pre-flight never flips a flag. It runs only when the
      // company opted in (`esiAutoApplicability` or an explicit crossing
      // action), and compares the same fixed basis the salary-version decision
      // uses with the ESI pack's own wage limit and the stored flag. The
      // default policy therefore emits no new finding at all.
      const today = new Date().toISOString().slice(0, 10);
      const policyDate = bounds ? bounds.start : today;
      const payrollPolicy = await loadTenantPolicyForDate(client, context.tenantId, policyDate);
      const esiCheckEnabled =
        payrollPolicy.esiAutoApplicability === true ||
        payrollPolicy.esiLimitCrossingAction !== undefined;
      const salaryByEmployee = new Map<
        string,
        { components: { components?: unknown[]; monthly?: Record<string, string> }; valid_from: string }
      >();
      if (esiCheckEnabled && employees.rows.length > 0) {
        const windowStart = bounds ? bounds.start : today;
        const windowEnd = bounds ? bounds.end : today;
        const salaryRows = await client.query<{
          employee_id: string;
          components: { components?: unknown[]; monthly?: Record<string, string> };
          valid_from: string;
        }>(
          `SELECT DISTINCT ON (employee_id) employee_id, components, valid_from
             FROM employee_salary_versions
            WHERE tenant_id = $1
              AND employee_id = ANY($2::uuid[])
              AND valid_from <= $3::date
              AND (valid_to IS NULL OR valid_to >= $4::date)
            ORDER BY employee_id, valid_from DESC`,
          [context.tenantId, employees.rows.map((row) => row.id), windowEnd, windowStart],
        );
        for (const row of salaryRows.rows) {
          salaryByEmployee.set(row.employee_id, {
            components: row.components ?? {},
            valid_from: String(row.valid_from).slice(0, 10),
          });
        }
      }

      const findings: OnboardingFinding[] = [];
      let blockedCount = 0;
      let overriddenCount = 0;

      for (const employee of employees.rows) {
        // A DRAFT may have no date of joining (0083). It is reported, not
        // filtered: `String(null)` is 'null', which compares as a date later
        // than every real one and would silently drop the employee from a
        // period-filtered preflight.
        if (employee.date_of_joining === null) {
          blockedCount += 1;
          findings.push({
            employeeId: employee.id,
            employeeCode: employee.employee_code,
            employeeName: employee.full_name,
            severity: 'BLOCKER',
            code: 'MISSING_JOINING_DATE',
            missing: [],
            overrideId: null,
            message: `${employee.employee_code} has no date of joining, so its payroll days cannot be counted.`,
            action: 'Record the date of joining before running payroll.',
          });
          continue;
        }
        if (bounds) {
          const join = String(employee.date_of_joining);
          const exit = employee.date_of_exit === null ? null : String(employee.date_of_exit);
          if (join > bounds.end) continue;
          if (exit !== null && exit < bounds.start) continue;
        }
        // ESI applicability: wage vs the pack limit, and the stored flag.
        // Apprentices are all-off by policy (owner decision 7) and are not
        // nagged about it. Only the two disagreement cases are reported.
        if (esiCheckEnabled && !isApprenticeEmploymentType(employee.employment_type)) {
          const version = salaryByEmployee.get(employee.id);
          if (version) {
            try {
              const disabled =
                employee.statutory_flags?.['personWithDisability'] === true ||
                employee.statutory_flags?.['esiDisabled'] === true;
              const decision = esiApplicabilityForMonthly({
                monthly: version.components.monthly ?? {},
                components: (version.components.components ?? []) as any,
                policy: payrollPolicy,
                packs: VERIFIED_RULE_PACKS,
                asOf: version.valid_from,
                disabled,
              });
              const crossed = BigInt(decision.basisPaise) > BigInt(decision.limitPaise);
              const esiFlag = employee.statutory_flags?.['esi'] === true;
              const severity =
                payrollPolicy.esiLimitCrossingAction === 'BLOCK' ? 'BLOCKER' : 'WARNING';
              if (crossed && esiFlag) {
                findings.push({
                  employeeId: employee.id,
                  employeeCode: employee.employee_code,
                  employeeName: employee.full_name,
                  severity,
                  code: 'ESI_LIMIT_CROSSING',
                  missing: [],
                  overrideId: null,
                  message:
                    `${employee.employee_code}: monthly ESI basis is ${decision.basisPaise} paise, above the ESI wage limit of ` +
                    `${decision.limitPaise} paise, but the ESI flag is ON. Coverage continues only to the end of the ` +
                    'contribution period (Apr–Sep / Oct–Mar).',
                  action:
                    'Re-evaluate the ESI flag for the next contribution period, or correct the salary basis.',
                });
              } else if (!crossed && !esiFlag && payrollPolicy.esiAutoApplicability === true) {
                findings.push({
                  employeeId: employee.id,
                  employeeCode: employee.employee_code,
                  employeeName: employee.full_name,
                  severity,
                  code: 'ESI_APPLICABILITY_MISMATCH',
                  missing: [],
                  overrideId: null,
                  message:
                    `${employee.employee_code}: monthly ESI basis is ${decision.basisPaise} paise, within the ESI wage limit of ` +
                    `${decision.limitPaise} paise, but the ESI flag is OFF.`,
                  action: 'Turn the ESI flag on for this employee (or correct the salary basis).',
                });
              }
            } catch {
              // A stored structure the engine cannot evaluate is a data problem
              // the report must survive: it is reported, never thrown.
              findings.push({
                employeeId: employee.id,
                employeeCode: employee.employee_code,
                employeeName: employee.full_name,
                severity: 'WARNING',
                code: 'ESI_APPLICABILITY_UNKNOWN',
                missing: [],
                overrideId: null,
                message: `${employee.employee_code}: the ESI applicability basis could not be computed from the latest salary version.`,
                action: 'Check the salary version components and monthly amounts.',
              });
            }
          }
        }
        const overrideRow = overrideByEmployee.get(employee.id);
        const override: GateOverride | null = overrideRow
          ? {
              id: overrideRow.id,
              actorId: overrideRow.actor_id,
              reason: overrideRow.reason,
              grantedAt: new Date(overrideRow.created_at).toISOString(),
              expiresAt: overrideRow.expires_at ? new Date(overrideRow.expires_at).toISOString() : null,
              revokedAt: null,
            }
          : null;
        const gates = computeGates(
          requirements.rows.filter((req) =>
            appliesToEmployee(req.applies_to, {
              employmentType: employee.employment_type,
              locationId: employee.location_id,
              departmentId: employee.department_id,
            }),
          ),
          documentsByEmployee.get(employee.id) ?? [],
          { providerId: this.verifier.providerId },
          override,
        );
        const missing = gates.presence.missing;
        if (missing.length === 0) continue;

        const names = missing.join(', ');
        if (override) {
          overriddenCount += 1;
          findings.push({
            employeeId: employee.id,
            employeeCode: employee.employee_code,
            employeeName: employee.full_name,
            severity: 'WARNING',
            code: DOCUMENTS_INCOMPLETE,
            missing,
            overrideId: override.id,
            message:
              `${employee.employee_code} is missing required document(s): ${names}. ` +
              `Payroll processing is allowed by an audited override (${override.id}), ` +
              `granted by ${overrideRow?.actor_name ?? overrideRow?.actor_email ?? 'an administrator'} ` +
              `on ${override.grantedAt}: ${override.reason} ` +
              'The identity is NOT verified.',
            action:
              'Ask the employee for the missing document(s), and check the override is still needed. ' +
              'The override does not verify anything.',
          });
        } else {
          blockedCount += 1;
          findings.push({
            employeeId: employee.id,
            employeeCode: employee.employee_code,
            employeeName: employee.full_name,
            severity: 'BLOCKER',
            code: DOCUMENTS_INCOMPLETE,
            missing,
            overrideId: null,
            message: `${employee.employee_code} is missing required document(s): ${names}.`,
            action:
              'Ask the employee for the missing document(s), or record an audited override ' +
              '(it needs a reason and a second person).',
          });
        }
      }

      const byFinding: Record<string, number> = {};
      for (const finding of findings) {
        byFinding[finding.code] = (byFinding[finding.code] ?? 0) + 1;
      }

      return {
        period: period ?? null,
        summary: {
          period: period ?? null,
          employeeCount: employees.rows.length,
          requirementCount: requirements.rows.filter((row) => row.required !== false).length,
          blockedCount,
          overriddenCount,
          byFinding,
        },
        findings,
      };
    });
  }
}
