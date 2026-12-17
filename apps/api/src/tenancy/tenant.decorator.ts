import { createParamDecorator, type ExecutionContext } from '@nestjs/common';
import type { Request } from 'express';
import type { TenantContext } from './tenant-context.js';

/** Injects the resolved tenant context (tenant id, user id, roles). */
export const Tenant = createParamDecorator(
  (_data: unknown, context: ExecutionContext): TenantContext => {
    const request = context.switchToHttp().getRequest<Request>();
    const resolved = request.hrms;
    if (!resolved) {
      throw new Error('No tenant context on the request — TenantGuard did not run.');
    }
    return resolved;
  },
);
