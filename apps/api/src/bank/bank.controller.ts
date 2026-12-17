import { Body, Controller, Get, Inject, Param, Post, UseGuards } from '@nestjs/common';
import { toJsonSafe } from '../common/serialize.js';
import { TenantGuard, requireRoles } from '../tenancy/tenant.guard.js';
import { Tenant } from '../tenancy/tenant.decorator.js';
import type { TenantContext } from '../tenancy/tenant-context.js';
import {
  BankService,
  type ConfirmBankFileRequest,
  type GenerateBankFileRequest,
  type ReturnBankLineRequest,
} from './bank.service.js';

@Controller('v1/bank-files')
@UseGuards(TenantGuard)
export class BankController {
  constructor(@Inject(BankService) private readonly bank: BankService) {}

  /** Build the payment instruction for an approved run (status GENERATED). */
  @Post()
  async generate(
    @Tenant() context: TenantContext,
    @Body() body: GenerateBankFileRequest,
  ): Promise<unknown> {
    requireRoles(context, 'payroll.bank');
    return toJsonSafe(await this.bank.generate(context, body));
  }

  @Get(':id')
  async get(@Tenant() context: TenantContext, @Param('id') id: string): Promise<unknown> {
    requireRoles(context, 'payroll.view');
    return toJsonSafe(await this.bank.get(context, id));
  }

  /** GENERATED → SENT: the file has been submitted to the bank. */
  @Post(':id/send')
  async send(@Tenant() context: TenantContext, @Param('id') id: string): Promise<unknown> {
    requireRoles(context, 'payroll.bank');
    return toJsonSafe(await this.bank.markSent(context, id));
  }

  /** Bank confirmation of individual credits; this is the only path to CONFIRMED. */
  @Post(':id/confirm')
  async confirm(
    @Tenant() context: TenantContext,
    @Param('id') id: string,
    @Body() body: ConfirmBankFileRequest,
  ): Promise<unknown> {
    requireRoles(context, 'payroll.bank');
    return toJsonSafe(await this.bank.confirm(context, id, body));
  }

  /** A bank return for one line (PENDING → RETURNED). */
  @Post(':id/return')
  async returnLine(
    @Tenant() context: TenantContext,
    @Param('id') id: string,
    @Body() body: ReturnBankLineRequest,
  ): Promise<unknown> {
    requireRoles(context, 'payroll.bank');
    return toJsonSafe(await this.bank.returnLine(context, id, body));
  }
}
