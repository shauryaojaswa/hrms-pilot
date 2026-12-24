import {
  BadRequestException,
  Body,
  Controller,
  ForbiddenException,
  Get,
  Headers,
  Inject,
  Put,
  UseGuards,
} from '@nestjs/common';
import { writeAuditLog } from '../audit/audit-log.js';
import { toJsonSafe } from '../common/serialize.js';
import { DatabaseService } from '../db/database.service.js';
import { IdempotencyService } from '../idempotency/idempotency.service.js';
import { TenantGuard, requireRoles } from '../tenancy/tenant.guard.js';
import { Tenant } from '../tenancy/tenant.decorator.js';
import type { TenantContext } from '../tenancy/tenant-context.js';
import {
  buildEmployeeCodePolicyPatch,
  readEmployeeCodePolicy,
  saveEmployeeCodePolicy,
  toEmployeeCodePolicyView,
  type EmployeeCodePolicyView,
} from './employee-code-policy.js';

/**
 *   GET /v1/employee-code-policy   read the company's auto-code policy (hr.view)
 *   PUT /v1/employee-code-policy   save an effective-dated policy (hr.write, unrestricted)
 */
@Controller('v1/employee-code-policy')
@UseGuards(TenantGuard)
export class EmployeeCodePolicyController {
  // Explicit @Inject: esbuild (vitest) does not emit design:paramtypes metadata.
  constructor(
    @Inject(DatabaseService) private readonly db: DatabaseService,
    @Inject(IdempotencyService) private readonly idem: IdempotencyService,
  ) {}

  @Get()
  async get(@Tenant() context: TenantContext): Promise<unknown> {
    requireRoles(context, 'hr.view');
    const policy = await this.db.withTenant(context.tenantId, (client) =>
      readEmployeeCodePolicy(client, context.tenantId),
    );
    return toJsonSafe(toEmployeeCodePolicyView(policy));
  }

  @Put()
  async put(
    @Tenant() context: TenantContext,
    @Body() body: unknown,
    @Headers('idempotency-key') key?: string,
  ): Promise<unknown> {
    requireRoles(context, 'hr.write');
    requireUnrestricted(context);
    if (!key) return toJsonSafe(await this.save(context, body));
    const result = await this.idem.run(
      context.tenantId,
      key,
      IdempotencyService.hashRequest('PUT', '/v1/employee-code-policy', body),
      async () => ({ status: 200, body: await this.save(context, body) }),
      { route: 'PUT /v1/employee-code-policy', actorId: context.userId },
    );
    return toJsonSafe(result.body);
  }

  private async save(
    context: TenantContext,
    body: unknown,
  ): Promise<EmployeeCodePolicyView> {
    return this.db.withTenant(context.tenantId, async (client) => {
      const current = await readEmployeeCodePolicy(client, context.tenantId);
      const { config, validFrom } = buildEmployeeCodePolicyPatch(current, body);
      const view = toEmployeeCodePolicyView({ ...config, validFrom });
      const collision = await client.query(
        'SELECT 1 FROM employees WHERE tenant_id = $1 AND employee_code = $2 LIMIT 1',
        [context.tenantId, view.previewExample],
      );
      if (collision.rows.length > 0) {
        throw new BadRequestException(
          'nextSequence candidate code already exists in this company; choose a higher nextSequence',
        );
      }
      await saveEmployeeCodePolicy(client, context.tenantId, config, validFrom, context.userId);
      await writeAuditLog(client, {
        tenantId: context.tenantId,
        actorId: context.userId,
        action: 'tenant_settings.employee_code_policy.saved',
        entity: 'tenant_settings',
        after: { ...config, validFrom },
      });
      return view;
    });
  }
}

/** Policy writes govern how the whole company's codes are minted: never narrowed scope. */
function requireUnrestricted(context: TenantContext): void {
  if (context.employeeId || (Array.isArray(context.entityIds) && context.entityIds.length > 0)) {
    throw new ForbiddenException('the employee code policy requires an unrestricted scope');
  }
}
