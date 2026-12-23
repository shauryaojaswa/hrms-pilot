/**
 * THE SALARY COMPONENT CATALOGUE - the admin surface (O5).
 *
 * The company's component vocabulary: read the effective set on a date, add a
 * component, and change one by creating its next version.
 *
 * WHAT EVERY ROUTE HERE REFUSES
 *
 *   * a caller with no tenant context never reaches a handler (TenantGuard);
 *   * a caller without the role never reaches a handler (requireRoles);
 *   * another company's catalogue is not visible and not writable - the
 *     database decides, through row-level security;
 *   * a circular formula, or one naming a code that does not exist, is a 400
 *     at save time (the service's DAG check);
 *   * a POST of an existing code is a 409: a change is a PATCH, and a PATCH
 *     is a new version, never an edit of history.
 */
import { Body, Controller, Get, Headers, Inject, Param, Patch, Post, Query, UseGuards } from '@nestjs/common';
import { IdempotencyService } from '../idempotency/idempotency.service.js';
import { toJsonSafe } from '../common/serialize.js';
import { TenantGuard, requireRoles } from '../tenancy/tenant.guard.js';
import { Tenant } from '../tenancy/tenant.decorator.js';
import type { TenantContext } from '../tenancy/tenant-context.js';
import { SalaryComponentsService } from './salary-components.service.js';

@Controller('v1/salary-components')
@UseGuards(TenantGuard)
export class SalaryComponentsController {
  constructor(
    @Inject(SalaryComponentsService) private readonly components: SalaryComponentsService,
    @Inject(IdempotencyService) private readonly idem: IdempotencyService,
  ) {}

  /**
   * The effective catalogue on a date (`onDate`, default today).
   *
   * Retired components are hidden unless `includeInactive=true` is asked
   * for: the company decides when it stops seeing a component it retired.
   */
  @Get()
  async list(
    @Tenant() context: TenantContext,
    @Query('onDate') onDate?: string,
    @Query('includeInactive') includeInactive?: string,
  ): Promise<unknown> {
    requireRoles(context, 'hr.view');
    return toJsonSafe(
      await this.components.list(
        context,
        onDate,
        includeInactive === 'true' || includeInactive === '1',
      ),
    );
  }

  /** A new component. A retried request with the same key gets the first answer. */
  @Post()
  async create(
    @Tenant() context: TenantContext,
    @Body() body: unknown,
    @Headers('idempotency-key') key?: string,
  ): Promise<unknown> {
    requireRoles(context, 'hr.write');
    if (!key) return toJsonSafe(await this.components.create(context, body));
    const result = await this.idem.run(
      context.tenantId,
      key,
      IdempotencyService.hashRequest('POST', '/v1/salary-components', body),
      async () => ({ status: 201, body: await this.components.create(context, body) }),
      { route: 'POST /v1/salary-components', actorId: context.userId },
    );
    return toJsonSafe(result.body);
  }

  /**
   * The next version of a component.
   *
   * The code comes from the path and may not change: the body may not rename
   * a component, only version it.
   */
  @Patch(':code')
  async update(
    @Tenant() context: TenantContext,
    @Param('code') code: string,
    @Body() body: unknown,
  ): Promise<unknown> {
    requireRoles(context, 'hr.write');
    return toJsonSafe(await this.components.update(context, code, body));
  }
}
