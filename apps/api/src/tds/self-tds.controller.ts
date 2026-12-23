/**
 * THE EMPLOYEE'S OWN TAX DECLARATION AND CERTIFICATE.
 *
 *   POST /v1/self/tds-declarations          the employee declares their figures
 *   GET  /v1/self/tds-form16                the certificate, as data
 *   GET  /v1/self/tds-form16/download       the certificate, as a file
 *
 * NO EMPLOYEE ID, ANYWHERE
 *
 * The employee is whatever the session resolves to (`SelfPrincipalGuard`).
 * No route here takes an employee id in the path, in the body or in a query
 * string - and a body that carries one is simply not one of the fields this
 * route reads, so naming somebody else changes nothing. The route table test
 * (`apps/api/test/unit/self-route-table.test.ts`) walks the router and fails
 * if a self route ever grows an employee id parameter.
 *
 * THE WRITE IS IDEMPOTENT
 *
 * A browser that retries after a flaky connection must not file two
 * declarations. With an `Idempotency-Key` the same key and the same body
 * replay the ORIGINAL answer; the same key with a DIFFERENT body is a 409
 * that names the mistake.
 *
 * THE WRITE IS EFFECTIVE-DATED
 *
 * A declaration says "these are my figures FROM this day". The day is the
 * `validFrom` field, it may be backdated inside the financial year, and it
 * may never be in the future.
 *
 * WHAT THE AUDIT TRAIL KEEPS
 *
 * The FACT of the declaration - who, when, which year, which regime, from
 * which day - and not the rupee amounts. The self surface's own rule: an
 * audit row cannot be withdrawn when the person leaves, so it does not carry
 * what the declaration row already holds.
 */
import {
  BadRequestException,
  Body,
  Controller,
  ForbiddenException,
  Get,
  Headers,
  Inject,
  Post,
  Query,
  Res,
  UseGuards,
} from '@nestjs/common';
import type { Response } from 'express';
import { toJsonSafe } from '../common/serialize.js';
import { TenantGuard } from '../tenancy/tenant.guard.js';
import { Tenant } from '../tenancy/tenant.decorator.js';
import type { TenantContext } from '../tenancy/tenant-context.js';
import { IdempotencyService } from '../idempotency/idempotency.service.js';
import { SelfPrincipalGuard } from '../self/self-principal.guard.js';
import { Form16Service } from './form16.service.js';
import { safeFileName, type Form16FileFormat } from './form16.model.js';
import { TdsDeclarationsService } from './tds-declaration.service.js';
import { currentFinancialYear, requireFinancialYear } from './tds-declaration.validation.js';
import { ValidationError } from '../common/validation.js';

@Controller('v1/self')
@UseGuards(TenantGuard, SelfPrincipalGuard)
export class SelfTdsController {
  constructor(
    @Inject(TdsDeclarationsService) private readonly declarations: TdsDeclarationsService,
    @Inject(Form16Service) private readonly form16: Form16Service,
    @Inject(IdempotencyService) private readonly idem: IdempotencyService,
  ) {}

/**
 * The employee declares their own figures.
 *
 * The body may carry an `employeeId`; it is not one of the fields this route
 * reads, so it changes nothing. The declaration lands on the session's
 * employee and on nothing else.
 */
@Post('tds-declarations')
async declare(
  @Tenant() context: TenantContext,
  @Body() body: unknown,
  @Headers('idempotency-key') key?: string,
): Promise<unknown> {
  const employeeId = this.employee(context);
  const request = {
    regime: (body as Record<string, unknown> | undefined)?.['regime'],
    financialYear: (body as Record<string, unknown> | undefined)?.['financialYear'],
    validFrom: (body as Record<string, unknown> | undefined)?.['validFrom'],
    hraMonthlyRentPaise: (body as Record<string, unknown> | undefined)?.['hraMonthlyRentPaise'],
    hraCity: (body as Record<string, unknown> | undefined)?.['hraCity'],
    childrenCount: (body as Record<string, unknown> | undefined)?.['childrenCount'],
    annualClaims: (body as Record<string, unknown> | undefined)?.['annualClaims'],
    section80CPaise: (body as Record<string, unknown> | undefined)?.['section80CPaise'],
    section80DPaise: (body as Record<string, unknown> | undefined)?.['section80DPaise'],
    section80CCD1BPaise: (body as Record<string, unknown> | undefined)?.['section80CCD1BPaise'],
    section80GPaise: (body as Record<string, unknown> | undefined)?.['section80GPaise'],
    section80TTAPaise: (body as Record<string, unknown> | undefined)?.['section80TTAPaise'],
    section80EPaise: (body as Record<string, unknown> | undefined)?.['section80EPaise'],
    section80GGPaise: (body as Record<string, unknown> | undefined)?.['section80GGPaise'],
    previousEmployerIncomePaise:
      (body as Record<string, unknown> | undefined)?.['previousEmployerIncomePaise'],
    previousEmployerTdsPaise:
      (body as Record<string, unknown> | undefined)?.['previousEmployerTdsPaise'],
    annualEmployerNpsPaise:
      (body as Record<string, unknown> | undefined)?.['annualEmployerNpsPaise'],
  };

  const write = () =>
    this.declarations.record(context, employeeId, body, { actorKind: 'EMPLOYEE_SELF' });

  if (!key) return toJsonSafe(await write());
  const result = await this.idem.run(
    context.tenantId,
    key,
    IdempotencyService.hashRequest('POST', '/v1/self/tds-declarations', request),
    async () => ({ status: 201, body: await write() }),
    { route: 'POST /v1/self/tds-declarations', actorId: context.userId },
  );
  return toJsonSafe(result.body);
}

/** The employee's own certificate, as data. */
@Get('tds-form16')
async certificate(
  @Tenant() context: TenantContext,
  @Query('financialYear') financialYear?: string,
): Promise<unknown> {
  const employeeId = this.employee(context);
  const year = this.year(financialYear);
  return toJsonSafe(await this.form16.build(context, employeeId, year));
}

/** The employee's own certificate, as a file. */
@Get('tds-form16/download')
async download(
  @Tenant() context: TenantContext,
  @Query('financialYear') financialYear: string | undefined,
  @Query('format') format: string | undefined,
  @Res() response: Response,
): Promise<void> {
  const employeeId = this.employee(context);
  const year = this.year(financialYear);
  const file = await this.form16.file(context, employeeId, year, this.format(format));
  response
    .status(200)
    .type(file.contentType)
    .setHeader('content-disposition', `attachment; filename="${safeFileName(file.fileName)}"`)
    .setHeader('x-content-type-options', 'nosniff')
    .setHeader('cache-control', 'no-store')
    .setHeader('x-hrms-verification', 'UNVERIFIED')
    .setHeader('x-hrms-signature', 'signature placeholder - not a digital signature')
    .send(file.body);
}

private employee(context: TenantContext): string {
  const employeeId = context.selfEmployeeId;
  if (!employeeId) {
    throw new ForbiddenException('this session is not bound to an employee of this tenant');
  }
  return employeeId;
}
private year(financialYear?: string): string {
  if (financialYear === undefined || financialYear === '') return currentFinancialYear();
  try {
    return requireFinancialYear(financialYear, 'financialYear');
  } catch (error) {
    if (error instanceof ValidationError) throw new BadRequestException(error.message);
    throw error;
  }
}
private format(format?: string): Form16FileFormat {
  if (format === undefined || format === '') return 'html';
  if (format === 'html' || format === 'pdf') return format;
  throw new BadRequestException('format must be html or pdf');
}
}
