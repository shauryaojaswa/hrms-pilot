/**
 * THE OFFER LETTER, ADMIN SIDE (design §3.3).
 *
 *   POST /v1/employees/:id/letters        issue an offer letter
 *   GET  /v1/employees/:id/letters        the letters of one employee
 *   GET  /v1/letters/:id                  one letter
 *   GET  /v1/letters/:id/download         its bytes, audited
 *   GET  /v1/letters/:id/verification     is it still the letter it was?
 *   GET  /v1/letters/:id/acceptances      who accepted it
 *
 * RBAC: issuing a letter needs `hr.write` AND `payroll.view` (design §3.3):
 * the letter states a payroll figure, and a person who may not see the
 * payroll may not write it into the world. Reading one needs `hr.view`.
 *
 * THE LETTER IS NOT A SIGNATURE
 *
 * Nothing here claims otherwise. The letter carries a tamper-evident record
 * and says so, and the answer of the verification route says in words what
 * that record is and what it is not.
 */
import {
  BadRequestException,
  Controller,
  Get,
  Inject,
  Param,
  Post,
  Res,
  UseGuards,
} from '@nestjs/common';
import type { Response } from 'express';
import { toJsonSafe } from '../common/serialize.js';
import { isUuid } from '../common/validation.js';
import { TenantGuard, requireRoles } from '../tenancy/tenant.guard.js';
import { Tenant } from '../tenancy/tenant.decorator.js';
import type { TenantContext } from '../tenancy/tenant-context.js';
import { LettersService } from './letters.service.js';

@Controller('v1')
@UseGuards(TenantGuard)
export class LettersController {
  constructor(@Inject(LettersService) private readonly letters: LettersService) {}

  /** Issue an offer letter, from the employee's ACTUAL compensation. */
  @Post('employees/:id/letters')
  async generate(
    @Tenant() context: TenantContext,
    @Param('id') id: string,
  ): Promise<unknown> {
    requireRoles(context, 'hr.write', 'payroll.view');
    if (!isUuid(id)) throw new BadRequestException('id must be a uuid');
    return toJsonSafe(await this.letters.generate(context, id));
  }

  /** The letters of one employee. */
  @Get('employees/:id/letters')
  async list(@Tenant() context: TenantContext, @Param('id') id: string): Promise<unknown> {
    requireRoles(context, 'hr.view');
    if (!isUuid(id)) throw new BadRequestException('id must be a uuid');
    return toJsonSafe({ items: await this.letters.list(context, id) });
  }

  /** One letter. */
  @Get('letters/:id')
  async get(@Tenant() context: TenantContext, @Param('id') id: string): Promise<unknown> {
    requireRoles(context, 'hr.view');
    if (!isUuid(id)) throw new BadRequestException('id must be a uuid');
    return toJsonSafe(await this.letters.get(context, id));
  }

  /**
   * The bytes.
   *
   * `Content-Disposition: attachment`, `X-Content-Type-Options: nosniff` and
   * `Cache-Control: no-store`: a letter is never rendered inline and never
   * cached. The signature's own description travels with the answer in a
   * header, so a downloaded file cannot be read as "signed".
   */
  @Get('letters/:id/download')
  async download(
    @Tenant() context: TenantContext,
    @Param('id') id: string,
    @Res() response: Response,
  ): Promise<void> {
    requireRoles(context, 'hr.view');
    if (!isUuid(id)) throw new BadRequestException('id must be a uuid');
    const file = await this.letters.download(context, id);
    const letter = await this.letters.get(context, id);
    response
      .status(200)
      .type(file.contentType)
      .setHeader('content-disposition', `attachment; filename="${file.fileName.replace(/"/g, '')}"`)
      .setHeader('x-content-type-options', 'nosniff')
      .setHeader('cache-control', 'no-store')
      .setHeader('x-hrms-signature', 'tamper-evident record')
      .setHeader('x-hrms-signature-digest', letter.signatureDigest)
      .send(file.body);
  }

  /**
   * Is the letter still the letter it was?
   *
   * The answer says which of the three checks failed, and repeats what the
   * record is: a tamper-evident record, and not a digital signature.
   */
  @Get('letters/:id/verification')
  async verification(@Tenant() context: TenantContext, @Param('id') id: string): Promise<unknown> {
    requireRoles(context, 'hr.view');
    if (!isUuid(id)) throw new BadRequestException('id must be a uuid');
    return toJsonSafe(await this.letters.verify(context, id));
  }

  /** Who accepted it. */
  @Get('letters/:id/acceptances')
  async acceptances(@Tenant() context: TenantContext, @Param('id') id: string): Promise<unknown> {
    requireRoles(context, 'hr.view');
    if (!isUuid(id)) throw new BadRequestException('id must be a uuid');
    return toJsonSafe({ items: await this.letters.acceptances(context, id) });
  }
}
