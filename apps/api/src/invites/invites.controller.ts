/**
 * THE EMPLOYEE ACCOUNT INVITE - the administrator's side.
 *
 *   POST /v1/employees/:id/invites                    mint a one-time code
 *   GET  /v1/employees/:id/invites                    the invite states
 *   GET  /v1/employees/:id/account                    the account and its invites
 *   POST /v1/employees/:id/invites/:inviteId/revoke   withdraw an outstanding code
 *
 * DENY BY DEFAULT
 *
 * Minting and revoking need `hr.write` AND an unrestricted scope - the same
 * rule the tenant administration uses (admin.service.ts). An account
 * credential is a grant of access to a person's own record, and that is a
 * tenant-wide decision, not an entity-bound one.
 *
 * Reading needs `hr.view`, because an administrator has to be able to see
 * WHY an employee cannot sign in.
 *
 * THE CODE IS SHOWN ONCE
 *
 * The response carries the clear code, and that is the only time it exists
 * outside the administrator's hands. There is no endpoint that can produce it
 * again: the row holds a keyed hash, and the product keeps no key that can
 * reverse a hash into a code.
 */
import {
  BadRequestException,
  Body,
  Controller,
  Get,
  Inject,
  Param,
  Post,
  UseGuards,
} from '@nestjs/common';
import { toJsonSafe } from '../common/serialize.js';
import { isUuid } from '../common/validation.js';
import { TenantGuard } from '../tenancy/tenant.guard.js';
import { Tenant } from '../tenancy/tenant.decorator.js';
import type { TenantContext } from '../tenancy/tenant-context.js';
import { InvitesService } from './invites.service.js';

@Controller('v1/employees')
@UseGuards(TenantGuard)
export class EmployeeInvitesController {
  constructor(@Inject(InvitesService) private readonly invites: InvitesService) {}

  /**
   * Mint a one-time invite code for this employee.
   *
   * The code is in the response, once. The employee redeems it; the
   * redemption creates the binding, and the employee it binds is the one
   * this invite names - never one the redeemer chooses.
   */
  @Post(':id/invites')
  async issue(
    @Tenant() context: TenantContext,
    @Param('id') id: string,
    @Body() body: unknown,
  ): Promise<unknown> {
    if (!isUuid(id)) throw new BadRequestException('id must be a uuid');
    const input = (body && typeof body === 'object' ? body : {}) as {
      expiresInHours?: unknown;
      sendEmail?: unknown;
    };
    return toJsonSafe(
      await this.invites.issue(context, id, {
        expiresInHours: input.expiresInHours,
        sendEmail: input.sendEmail,
      }),
    );
  }

  /** Every invite of this employee, newest first. The code is never in here. */
  @Get(':id/invites')
  async list(@Tenant() context: TenantContext, @Param('id') id: string): Promise<unknown> {
    if (!isUuid(id)) throw new BadRequestException('id must be a uuid');
    return toJsonSafe({ items: await this.invites.list(context, id) });
  }

  /**
   * The account and its invites: is this employee bound to an account, and
   * what invites are outstanding.
   */
  @Get(':id/account')
  async account(@Tenant() context: TenantContext, @Param('id') id: string): Promise<unknown> {
    if (!isUuid(id)) throw new BadRequestException('id must be a uuid');
    return toJsonSafe(await this.invites.account(context, id));
  }

  /** Withdraw an outstanding invite. The row keeps the evidence. */
  @Post(':id/invites/:inviteId/revoke')
  async revoke(
    @Tenant() context: TenantContext,
    @Param('id') id: string,
    @Param('inviteId') inviteId: string,
    @Body() body: unknown,
  ): Promise<unknown> {
    if (!isUuid(id)) throw new BadRequestException('id must be a uuid');
    if (!isUuid(inviteId)) throw new BadRequestException('inviteId must be a uuid');
    const input = (body && typeof body === 'object' ? body : {}) as { reason?: unknown };
    const reason = typeof input.reason === 'string' ? input.reason : '';
    return toJsonSafe(await this.invites.revoke(context, id, inviteId, reason));
  }
}
