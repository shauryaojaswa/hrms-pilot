import { BadRequestException, Body, Controller, Get, Inject, Param, Post, UseGuards } from '@nestjs/common';
import { toJsonSafe } from '../common/serialize.js';
import { TenantGuard, requireRoles } from '../tenancy/tenant.guard.js';
import { Tenant } from '../tenancy/tenant.decorator.js';
import type { TenantContext } from '../tenancy/tenant-context.js';
import { ReconciliationService, type ClassifyRequest, type ImportRequest } from './reconciliation.service.js';

@Controller('v1/reconciliation')
@UseGuards(TenantGuard)
export class ReconciliationController {
  constructor(@Inject(ReconciliationService) private readonly svc: ReconciliationService) {}

  @Post('imports')
  async createImport(@Tenant() context: TenantContext, @Body() body: unknown): Promise<unknown> {
    requireRoles(context, 'payroll.run');
    const req = parseImport(body);
    return toJsonSafe(await this.svc.createImport(context, req));
  }

  @Post('imports/:id/compare')
  async compare(@Tenant() context: TenantContext, @Param('id') id: string): Promise<unknown> {
    requireRoles(context, 'payroll.run');
    return toJsonSafe(await this.svc.compare(context, id));
  }

  @Post('differences/:id/classify')
  async classify(@Tenant() context: TenantContext, @Param('id') id: string, @Body() body: unknown): Promise<unknown> {
    requireRoles(context, 'payroll.approve');
    const req = parseClassify(body);
    return toJsonSafe(await this.svc.classify(context, id, req));
  }

  @Get('imports/:id/report')
  async report(@Tenant() context: TenantContext, @Param('id') id: string): Promise<unknown> {
    requireRoles(context, 'payroll.view');
    return toJsonSafe(await this.svc.report(context, id));
  }
}

function extractCsv(body: unknown): string {
  if (typeof body === 'string') return body;
  if (body !== null && typeof body === 'object') {
    const value = (body as { csv?: unknown }).csv;
    if (typeof value === 'string') return value;
  }
  throw new BadRequestException('send the CSV as JSON with a "csv" field');
}

function parseImport(body: unknown): ImportRequest {
  if (body !== null && typeof body === 'object') {
    const b = body as { runId?: unknown; fileName?: unknown; csv?: unknown };
    if (typeof b.runId === 'string' && typeof b.csv === 'string') {
      return { runId: b.runId, fileName: typeof b.fileName === 'string' ? b.fileName : undefined, csv: b.csv };
    }
    // allow csv as whole body string? no
  }
  // maybe body is string csv but runId in query not available; reject
  throw new BadRequestException('body must be JSON with runId and csv');
}

function parseClassify(body: unknown): ClassifyRequest {
  if (body === null || typeof body !== 'object') throw new BadRequestException('body required');
  const b = body as { classification?: unknown; note?: unknown };
  if (typeof b.classification !== 'string') throw new BadRequestException('classification required');
  if (typeof b.note !== 'string') throw new BadRequestException('note required');
  return { classification: b.classification as any, note: b.note };
}