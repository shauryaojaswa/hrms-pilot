/**
 * THE READINESS OF ONE EMPLOYEE (design §3.7).
 *
 * The checklist and the THREE gates, with the audited override folded in.
 *
 * WHY A SEPARATE SERVICE
 *
 * The vault owns the DOCUMENTS and the verification seam; the onboarding
 * module owns the OVERRIDE, which is a decision and not a document. The
 * readiness service is where the two are read together, so that there is
 * exactly ONE place where the processing gate is computed and exactly ONE
 * place where the override can reach it.
 *
 * WHAT THE OVERRIDE REACHES, AND WHAT IT DOES NOT
 *
 * It reaches the THIRD gate - "may payroll proceed" - and it reaches
 * nothing else. The verification answer is computed from the documents and
 * the verifier, and an override cannot move it: there is no code path from
 * an override to `verification.state`. The words on the screen say which of
 * the two it was.
 */
import { Inject, Injectable } from '@nestjs/common';
import { DocumentsService } from '../documents/documents.service.js';
import type { TenantContext } from '../tenancy/tenant-context.js';
import { OnboardingOverrideService } from './override.service.js';

@Injectable()
export class ReadinessService {
  constructor(
    @Inject(DocumentsService) private readonly documents: DocumentsService,
    @Inject(OnboardingOverrideService) private readonly overrides: OnboardingOverrideService,
  ) {}

  /**
   * The checklist and the three gates of one employee.
   *
   * `scope` decides whose view it is: `EMPLOYEE` is the employee's own
   * (the transaction names the employee, and the policy narrows the rows to
   * it); `TENANT` is the administrator's.
   *
   * The override carries the name of the person who granted it, because a
   * human surface never prints an id.
   */
  async checklist(
    context: TenantContext,
    employeeId: string,
    scope: 'TENANT' | 'EMPLOYEE' = 'TENANT',
  ): Promise<any> {
    const override = await this.overrides.active(context, employeeId, scope);
    const checklist = await this.documents.checklist(context, employeeId, scope, override);
    const actorName = override
      ? await this.overrides.nameFor(context, override.actorId)
      : null;
    return {
      ...checklist,
      override: override
        ? {
            id: override.id,
            actorId: override.actorId,
            actorName,
            reason: override.reason,
            grantedAt: override.grantedAt,
            expiresAt: override.expiresAt,
          }
        : null,
    };
  }

  /**
   * The state of the checklist at this moment, for the override's snapshot.
   *
   * The snapshot is what was missing WHEN the decision was made. A later
   * upload must not rewrite it, so it is a copy and not a live query.
   */
  async snapshot(
    context: TenantContext,
    employeeId: string,
  ): Promise<{ missing: string[]; requirements: any[]; documents: any[] }> {
    const checklist = await this.documents.checklist(context, employeeId, 'TENANT');
    return {
      missing: checklist.gates.presence.missing,
      requirements: checklist.requirements,
      documents: checklist.documents,
    };
  }
}
