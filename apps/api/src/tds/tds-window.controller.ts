/**
 * THE DECLARATION WINDOW - the employer's side.
 *
 *   GET  /v1/tds/declaration-window              the window of a financial year
 *   POST /v1/tds/declaration-window/open         open it
 *   POST /v1/tds/declaration-window/close        close it
 *   GET  /v1/tds/declaration-window/pending      who has not declared yet
 *   POST /v1/tds/declarations/:declarationId/review   approve or reject
 *
 * WHO MAY DO WHAT
 *
 *   Opening, closing and reviewing need `hr.write`: they are the employer's
 *   decisions about the employer's own payroll. Reading the window and the
 *   pending list needs `hr.view`, because a payroll officer who may run the
 *   payroll has to be able to see who is still outstanding.
 *
 * THE PENDING LIST NAMES PEOPLE
 *
 * The pre-flight warning is not a count. A count tells an officer that
 * something is wrong; a NAME tells them who to ask. So the list carries the
 * employee code, the name and what is outstanding - a declaration that was
 * never filed, one that is waiting for a decision, or one that was rejected
 * and not replaced.
 */
import {
  BadRequestException,
  Body,
  Controller,
  Get,
  Inject,
  Param,
  Post,
  Query,
  UseGuards,
} from '@nestjs/common';
import { toJsonSafe } from '../common/serialize.js';
import { isUuid } from '../common/validation.js';
import { TenantGuard, requireRoles } from '../tenancy/tenant.guard.js';
import { Tenant } from '../tenancy/tenant.decorator.js';
import type { TenantContext } from '../tenancy/tenant-context.js';
import { TdsWindowService } from './tds-window.service.js';
import {
  currentFinancialYear,
  requireFinancialYear,
  requireRemarks,
  requireReviewDecision,
} from './tds-declaration.validation.js';
import { ValidationError } from '../common/validation.js';

@Controller('v1/tds')
@UseGuards(TenantGuard)
export class TdsWindowController {
  constructor(@Inject(TdsWindowService) private readonly window: TdsWindowService) {}

  /** The window of a financial year, and what it is holding. */
  @Get('declaration-window')
  async read(
    @Tenant() context: TenantContext,
    @Query('financialYear') financialYear?: string,
  ): Promise<unknown> {
    requireRoles(context, 'hr.view');
    const year = this.year(financialYear);
    const [window, pending] = await Promise.all([
      this.window.window(context, year),
      this.window.pending(context, year),
    ]);
    return toJsonSafe({
      window,
      pendingCount: pending.length,
      notDeclaredCount: pending.filter((row) => row.state === 'NOT_DECLARED').length,
      awaitingReviewCount: pending.filter((row) => row.state === 'AWAITING_REVIEW').length,
      rejectedCount: pending.filter((row) => row.state === 'REJECTED').length,
    });
  }

  /** Open the window for a financial year. */
  @Post('declaration-window/open')
  async open(
    @Tenant() context: TenantContext,
    @Body() body: unknown,
  ): Promise<unknown> {
    requireRoles(context, 'hr.write');
    const year = this.year(this.bodyField(body, 'financialYear'));
    const note = this.bodyField(body, 'note');
    const closesOn = this.bodyField(body, 'closesOn');
    return toJsonSafe(
      await this.window.open(context, year, note ?? undefined, closesOn ?? undefined),
    );
  }

  /** Close the window. After this, a declaration for that year is refused. */
  @Post('declaration-window/close')
  async close(
    @Tenant() context: TenantContext,
    @Body() body: unknown,
  ): Promise<unknown> {
    requireRoles(context, 'hr.write');
    const year = this.year(this.bodyField(body, 'financialYear'));
    return toJsonSafe(await this.window.close(context, year));
  }

  /** Everybody whose declaration is still outstanding, BY NAME. */
  @Get('declaration-window/pending')
  async pending(
    @Tenant() context: TenantContext,
    @Query('financialYear') financialYear?: string,
  ): Promise<unknown> {
    requireRoles(context, 'hr.view');
    const year = this.year(financialYear);
    const items = await this.window.pending(context, year);
    return toJsonSafe({ financialYear: year, items });
  }

  /**
   * Approve or reject one declaration, with a remark.
   *
   * A rejection MUST say why: the employee has to be able to act on it, and
   * a refusal nobody can act on is not a decision.
   */
  @Post('declarations/:declarationId/review')
  async review(
    @Tenant() context: TenantContext,
    @Param('declarationId') declarationId: string,
    @Body() body: unknown,
  ): Promise<unknown> {
    requireRoles(context, 'hr.write');
    if (!isUuid(declarationId)) throw new BadRequestException('declarationId must be a uuid');
    const decision = requireReviewDecision(this.bodyField(body, 'decision'));
    const remarks = requireRemarks(this.bodyField(body, 'remarks'), decision);
    return toJsonSafe(await this.window.review(context, declarationId, decision, remarks));
  }

  private year(financialYear?: string | null): string {
    if (financialYear === undefined || financialYear === null || financialYear === '') {
      return currentFinancialYear();
    }
    try {
      return requireFinancialYear(financialYear, 'financialYear');
    } catch (error) {
      if (error instanceof ValidationError) throw new BadRequestException(error.message);
      throw error;
    }
  }

  private bodyField(body: unknown, field: string): string | undefined {
    if (body === null || typeof body !== 'object' || Array.isArray(body)) return undefined;
    const value = (body as Record<string, unknown>)[field];
    if (value === undefined || value === null) return undefined;
    return typeof value === 'string' ? value : String(value);
  }
}
