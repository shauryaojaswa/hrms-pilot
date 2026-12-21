/**
 * THE EMPLOYEE'S OWN LETTERS (design §3.3, §5(e)).
 *
 *   GET  /v1/self/letters              the letters the caller holds
 *   GET  /v1/self/letters/:id/download the bytes of one of them
 *   POST /v1/self/letters/:id/accept   the caller's acceptance of one
 *
 * NO EMPLOYEE ID
 *
 * The letter's id is in the path, and it is checked against the caller's own
 * employee: the transaction names the employee, so the row-level-security
 * policy narrows the read to that employee even if the query forgot its own
 * WHERE clause (design §2.1). There is no way to name somebody else's
 * letter and read it.
 *
 * THE ACCEPTANCE IS NOT A SIGNATURE
 *
 * The employee types a name and accepts. The record says who accepted, what
 * they typed, which bytes they accepted and when, and it is audited as
 * `letter.accepted` - never as `letter.signed`. The surface says "electronic
 * acceptance - not a digital signature" (design §5(e)).
 */
import {
  BadRequestException,
  Body,
  Controller,
  ForbiddenException,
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
import { TenantGuard } from '../tenancy/tenant.guard.js';
import { Tenant } from '../tenancy/tenant.decorator.js';
import type { TenantContext } from '../tenancy/tenant-context.js';
import { LettersService } from '../letters/letters.service.js';
import { SelfPrincipalGuard } from './self-principal.guard.js';

@Controller('v1/self/letters')
@UseGuards(TenantGuard, SelfPrincipalGuard)
export class SelfLettersController {
  constructor(@Inject(LettersService) private readonly letters: LettersService) {}

  /** The caller's own letters. */
  @Get()
  async list(@Tenant() context: TenantContext): Promise<unknown> {
    const employeeId = this.employee(context);
    return toJsonSafe({ items: await this.letters.list(context, employeeId) });
  }

  /** The bytes of one of the caller's own letters. */
  @Get(':id/download')
  async download(
    @Tenant() context: TenantContext,
    @Param('id') id: string,
    @Res() response: Response,
  ): Promise<void> {
    const employeeId = this.employee(context);
    if (!isUuid(id)) throw new BadRequestException('id must be a uuid');
    const file = await this.letters.download(context, id, 'EMPLOYEE', employeeId);
    response
      .status(200)
      .type(file.contentType)
      .setHeader('content-disposition', `attachment; filename="${file.fileName.replace(/"/g, '')}"`)
      .setHeader('x-content-type-options', 'nosniff')
      .setHeader('cache-control', 'no-store')
      .setHeader('x-hrms-signature', 'tamper-evident record')
      .send(file.body);
  }

  /**
   * The caller's acceptance.
   *
   * A typed name and an explicit act. It is evidence of assent, and it is
   * NOT a digital signature: the label on the answer says so.
   */
  @Post(':id/accept')
  async accept(
    @Tenant() context: TenantContext,
    @Param('id') id: string,
    @Body() body: unknown,
  ): Promise<unknown> {
    const employeeId = this.employee(context);
    if (!isUuid(id)) throw new BadRequestException('id must be a uuid');
    const input = (body && typeof body === 'object' ? body : {}) as Record<string, unknown>;
    const name = typeof input.name === 'string' ? input.name : '';
    return toJsonSafe(await this.letters.accept(context, employeeId, id, name));
  }

  /** The employee this request acts as. */
  private employee(context: TenantContext): string {
    const employeeId = context.selfEmployeeId;
    if (!employeeId) {
      throw new ForbiddenException('this session is not bound to an employee of this tenant');
    }
    return employeeId;
  }
}
