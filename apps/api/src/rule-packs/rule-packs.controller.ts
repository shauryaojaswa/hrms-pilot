import { Controller, Get, Inject, Query, UseGuards } from '@nestjs/common';
import { toJsonSafe } from '../common/serialize.js';
import { TenantGuard } from '../tenancy/tenant.guard.js';
import { Tenant } from '../tenancy/tenant.decorator.js';
import type { TenantContext } from '../tenancy/tenant-context.js';
import { RulePacksService } from './rule-packs.service.js';

@Controller('v1/rule-packs')
@UseGuards(TenantGuard)
export class RulePacksController {
  constructor(@Inject(RulePacksService) private readonly rulePacks: RulePacksService) {}

  @Get()
  async list(
    @Query('code') code: string | undefined,
    @Query('state') state: string | undefined,
    @Tenant() context: TenantContext,
  ): Promise<unknown> {
    const packs = await this.rulePacks.effective(context.tenantId, { code, state });
    return toJsonSafe({
      count: packs.length,
      packs: packs.map((pack) => ({
        code: pack.code,
        version: pack.version,
        state: pack.state,
        localBody: pack.localBody,
        effectiveFrom: pack.effectiveFrom,
        effectiveTo: pack.effectiveTo,
        notes: pack.notes,
        payload: pack.payload,
      })),
    });
  }
}
