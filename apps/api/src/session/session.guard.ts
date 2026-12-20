import {
  Inject,
  Injectable,
  ServiceUnavailableException,
  UnauthorizedException,
} from '@nestjs/common';
import type { CanActivate, ExecutionContext } from '@nestjs/common';
import type { Request } from 'express';
import { SessionService } from './session.service.js';

@Injectable()
export class SessionAuthGuard implements CanActivate {
  constructor(@Inject(SessionService) private readonly session: SessionService) {}

  async canActivate(context: ExecutionContext): Promise<boolean> {
    const request = context.switchToHttp().getRequest<Request>();

    // A session store that could not be REACHED is a server failure, not an
    // authentication failure, and the two must not be confused. The store is a
    // database read; a database that cannot be reached says nothing about
    // whether the caller is signed in.
    //
    // Answering 401 there tells the browser its session is gone, and the web
    // app sends the user to the identity provider to sign in again — because
    // the database was briefly down. On 19 December the database was
    // unreachable for a few seconds and every signed-in user was thrown out of
    // the product. A store that is unavailable is a 503: retry, do not sign in
    // again. This is the same rule the tenant guard applies.
    let ctx: Awaited<ReturnType<SessionService['resolveFromCookie']>> = null;
    let storeUnavailable = false;
    try {
      ctx = await this.session.resolveFromCookie(request.header('cookie'));
    } catch {
      storeUnavailable = true;
    }
    if (!ctx) {
      if (storeUnavailable) {
        throw new ServiceUnavailableException('the session store is unavailable');
      }
      throw new UnauthorizedException('No valid session');
    }
    request.hrms = ctx;
    return true;
  }
}
