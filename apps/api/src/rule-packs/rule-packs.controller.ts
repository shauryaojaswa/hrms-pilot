import { BadRequestException, Body, Controller, Get, Inject, Param, Post, Query, UseGuards } from '@nestjs/common';
import { toJsonSafe } from '../common/serialize.js';
import { isDateString } from '../common/validation.js';
import { TenantGuard, requireRoles } from '../tenancy/tenant.guard.js';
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
    requireRoles(context, 'payroll.view');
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

  /**
   * Propose a tenant rule-pack (maker).
   *
   * The pack is validated structurally, stored as DRAFT and a maker-checker
   * request is opened. Nothing is applied until a DIFFERENT authenticated user
   * approves it — the approver is never a value the caller supplies.
   */
  @Post()
  async propose(
    @Tenant() context: TenantContext,
    @Body()
    body: {
      code?: string;
      state?: string | null;
      localBody?: string | null;
      version?: string;
      effectiveFrom?: string;
      effectiveTo?: string | null;
      payload?: unknown;
      notes?: string[];
    },
  ): Promise<unknown> {
    requireRoles(context, 'payroll.rules.publish');
    const message = this.validatePack(body);
    if (message !== null) throw new BadRequestException(message);
    const proposed = await this.rulePacks.propose(context.tenantId, context.userId, {
      code: body.code!,
      state: body.state ?? null,
      localBody: body.localBody ?? null,
      version: body.version!,
      effectiveFrom: body.effectiveFrom!,
      effectiveTo: body.effectiveTo ?? null,
      payload: body.payload,
      notes: body.notes,
    });
    return { status: 'PENDING_APPROVAL', ...proposed };
  }

  /** Approve a proposed pack (checker) — a second, different user. */
  @Post('requests/:id/approve')
  async approve(@Tenant() context: TenantContext, @Param('id') requestId: string): Promise<unknown> {
    requireRoles(context, 'payroll.rules.publish');
    await this.rulePacks.approve(context.tenantId, requestId, context.userId);
    return { status: 'PUBLISHED', requestId };
  }

  private validatePack(body: {
    code?: string;
    version?: string;
    effectiveFrom?: string;
    effectiveTo?: string | null;
    payload?: unknown;
  }): string | null {
    const codes = ['PF', 'ESI', 'PT', 'LWF', 'TDS', 'BONUS', 'GRATUITY', 'WAGES'];
    if (!body.code || !codes.includes(body.code)) return 'code must be a known rule-pack code';
    if (!body.version || body.version.trim().length === 0) return 'version is required';
    if (!body.effectiveFrom || !isDateString(body.effectiveFrom)) {
      return 'effectiveFrom must be a YYYY-MM-DD date';
    }
    if (body.effectiveTo !== undefined && body.effectiveTo !== null && !isDateString(body.effectiveTo)) {
      return 'effectiveTo must be a YYYY-MM-DD date';
    }
    if (body.payload === null || typeof body.payload !== 'object') return 'payload must be an object';
    return null;
  }
}
