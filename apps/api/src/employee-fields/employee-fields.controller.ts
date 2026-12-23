/**
 * THE COMPANY'S OWN EMPLOYEE FIELDS - the admin surface.
 *
 * A company defines what an employee carries. The routes here are the
 * company's: read the field set, add a field, change one.
 *
 * WHAT EVERY ROUTE HERE REFUSES
 *
 *   * a caller with no tenant context never reaches a handler (TenantGuard);
 *   * a caller without the role never reaches the handler (requireRoles);
 *   * a caller narrowed to an employee or to a legal entity never changes
 *     the field set (the service refuses it): the field set is a
 *     company-wide decision, and one that differs per legal entity is not a
 *     field set;
 *   * another company's fields are not visible and not writable - the
 *     database decides, through row-level security;
 *   * a system field's key, type and section never move: the code reads a
 *     system field by name.
 */
import { Body, Controller, Get, Headers, Inject, Param, Patch, Post, Query, UseGuards } from '@nestjs/common';
import { IdempotencyService } from '../idempotency/idempotency.service.js';
import { toJsonSafe } from '../common/serialize.js';
import { TenantGuard, requireRoles } from '../tenancy/tenant.guard.js';
import { Tenant } from '../tenancy/tenant.decorator.js';
import type { TenantContext } from '../tenancy/tenant-context.js';
import { EmployeeFieldsService } from './employee-fields.service.js';

@Controller('v1/employee-fields')
@UseGuards(TenantGuard)
export class EmployeeFieldsController {
  constructor(
    @Inject(EmployeeFieldsService) private readonly fields: EmployeeFieldsService,
    @Inject(IdempotencyService) private readonly idem: IdempotencyService,
  ) {}

  /**
   * The company's fields.
   *
   * A retired field is hidden by default and shown when it is asked for:
   * the values stay, and the company decides when it stops seeing them.
   */
  @Get()
  async list(
    @Tenant() context: TenantContext,
    @Query('includeInactive') includeInactive?: string,
  ): Promise<unknown> {
    requireRoles(context, 'hr.view');
    const include = includeInactive === 'true' || includeInactive === '1';
    const items = await this.fields.listDefinitions(context.tenantId, { includeInactive: include });
    return toJsonSafe({ items });
  }

  /**
   * A field the company defines for itself.
   */
  @Post()
  async create(
    @Tenant() context: TenantContext,
    @Body() body: unknown,
    @Headers('idempotency-key') key?: string,
  ): Promise<unknown> {
    requireRoles(context, 'hr.write');
    // A field definition is created once: a retried request with the same
    // Idempotency-Key gets the answer the first one produced, never a 409
    // for a field the caller already created.
    if (!key) return toJsonSafe(await this.fields.createDefinition(context, body));
    const result = await this.idem.run(
      context.tenantId,
      key,
      IdempotencyService.hashRequest('POST', '/v1/employee-fields', body),
      async () => ({ status: 201, body: await this.fields.createDefinition(context, body) }),
      { route: 'POST /v1/employee-fields', actorId: context.userId },
    );
    return toJsonSafe(result.body);
  }

  /**
   * A change to a field.
   *
   * A system field may be re-labelled, re-ordered, made required or retired.
   * Its key, its type and its section may not move. A custom field may be
   * retired too - its values are kept.
   */
  @Patch(':fieldKey')
  async update(
    @Tenant() context: TenantContext,
    @Param('fieldKey') fieldKey: string,
    @Body() body: unknown,
  ): Promise<unknown> {
    requireRoles(context, 'hr.write');
    return toJsonSafe(await this.fields.updateDefinition(context, fieldKey, body));
  }
}
