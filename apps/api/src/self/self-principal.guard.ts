/**
 * The self principal guard.
 *
 * It runs on the SELF SURFACE only, after the tenant guard has resolved the
 * caller. It answers one question - WHICH EMPLOYEE IS THIS CALLER? - and it
 * refuses the request when the answer is "none".
 *
 * WHY A CLASS-LEVEL GUARD AND NOT A CHECK IN EVERY HANDLER
 *
 * The equality check `if (ctx.employeeId !== id) requireRoles(ctx, 'hr.view')`
 * that every existing controller repeats is correct today, but it is a
 * CONVENTION: it is enforced by remembering, and a controller that forgets
 * it is a horizontal privilege bug inside the tenant - any employee reading
 * any colleague's documents.
 *
 * Here there is NOTHING TO COMPARE. No route under `v1/self` carries an
 * employee id - not in the path, not in the body, not in a query string - so
 * there is no id to forget to check, and there is no "get employee X" for a
 * self caller. There is only "get me".
 *
 * DENY BY DEFAULT
 *
 * A session that resolves to no employee is refused with 403. There is no
 * default-allow path: no fallback to the scope, no fallback to a header, no
 * fallback to "the only employee in the tenant".
 */
import {
  Inject,
  Injectable,
  UnauthorizedException,
} from '@nestjs/common';
import type { CanActivate, ExecutionContext } from '@nestjs/common';
import type { Request } from 'express';
import { SelfService } from './self.service.js';

@Injectable()
export class SelfPrincipalGuard implements CanActivate {
  constructor(@Inject(SelfService) private readonly self: SelfService) {}

  async canActivate(context: ExecutionContext): Promise<boolean> {
    const request = context.switchToHttp().getRequest<Request>();
    const resolved = request.hrms;
    if (!resolved) {
      // The tenant guard did not run, or it refused. Either way there is no
      // identity, so there is no principal.
      throw new UnauthorizedException(
        'No tenant context. Provide a verified identity with a tenant claim.',
      );
    }

    // The employee is resolved FRESH, from the membership, inside the
    // tenant's own context - not from the cached scope, and not from
    // anything the caller sent. A stale binding names another person's
    // record, and a caller-supplied id is a name, not an identity.
    const principal = await this.self.resolvePrincipal(resolved);

    // The request is now a SELF request: the employee is the subject, and
    // `selfEmployeeId` is the only employee this request may ever be about.
    request.hrms = {
      ...resolved,
      actorKind: 'EMPLOYEE_SELF',
      selfEmployeeId: principal.employeeId,
      // The self surface acts on the employee's own record. The manager
      // anchor is a widening dimension and has no meaning here: a self
      // request is about ONE employee, and the direct reports of that
      // employee are not part of it.
      reportIds: null,
    };
    return true;
  }
}
