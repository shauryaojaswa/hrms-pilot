/**
 * The route table of the self surface.
 *
 * THE RULE
 *
 * No route under `v1/self` may take an employee id - not in the path, not in
 * the body, not in a query string. The employee is whatever the session
 * resolves to. There is no "get employee X" for a self caller, because a
 * self-service caller must not be able to NAME someone else: there would be
 * nothing left to compare.
 *
 * A convention is not a boundary, and this test is the boundary's tripwire:
 * it walks the router the application actually built and fails if a route
 * under the self surface ever grows an employee id parameter.
 *
 * It also reads the controller's own source: the surface must not read an
 * employee id out of the request at all, in any decorator.
 */
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { NestFactory } from '@nestjs/core';
import type { INestApplication } from '@nestjs/common';
import { AppModule } from '../../src/app.module.js';

interface RouteInfo {
  path: string;
  methods: string[];
}

let app: INestApplication;
let routes: RouteInfo[] = [];

const CONTROLLER_SOURCE = fileURLToPath(new URL('../../src/self/self.controller.ts', import.meta.url));

/** Walk an Express router's layers and collect the routes. */
function collectRoutes(instance: any, prefix = '', found: RouteInfo[] = []): RouteInfo[] {
  const stack: any[] = instance?._router?.stack ?? instance?.router?.stack ?? [];
  for (const layer of stack) {
    if (layer?.route) {
      found.push({
        path: `${prefix}${layer.route.path ?? ''}`,
        methods: Object.keys(layer.route.methods ?? {}).filter((m) => m !== '_all'),
      });
    } else if (Array.isArray(layer?.handle?.stack)) {
      // A mounted router: its layers live one level down.
      collectRoutes({ _router: layer.handle }, `${prefix}${layer.path ?? ''}`, found);
    }
  }
  return found;
}

/** Strip comments, so a docstring cannot fail the source check. */
function withoutComments(source: string): string {
  return source.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');
}

beforeAll(async () => {
  app = await NestFactory.create(AppModule, { logger: ['error'] });
  await app.init();
  const instance = app.getHttpAdapter().getInstance();
  routes = collectRoutes(instance);
}, 60_000);

afterAll(async () => {
  await app?.close();
});

describe('the self surface route table', () => {
  const selfRoutes = () => routes.filter((r) => r.path.startsWith('/v1/self'));

  it('has routes at all - the surface is not empty by accident', () => {
    expect(selfRoutes().length).toBeGreaterThan(0);
  });

  it('declares NO employee id parameter on any route', () => {
    for (const route of selfRoutes()) {
      const params = [...route.path.matchAll(/:([A-Za-z0-9_]+)/g)].map((m) => m[1] ?? '');
      for (const param of params) {
        expect(
          param.toLowerCase(),
          `${route.path} declares the parameter "${param}" - the self surface must not name an employee`,
        ).not.toMatch(/employee/);
      }
    }
  });

  it('has no route that reaches an employee collection', () => {
    for (const route of selfRoutes()) {
      expect(
        route.path.toLowerCase(),
        `${route.path} is a route into an employee collection`,
      ).not.toContain('/employees');
    }
  });

  it('reads no body and no employee id out of the request', () => {
    const source = withoutComments(readFileSync(CONTROLLER_SOURCE, 'utf8'));
    expect(source).not.toMatch(/@Body\b/);
    expect(source).not.toMatch(/employeeId/);
    expect(source).not.toMatch(/employee_id/);
  });

  it('is registered under the tenant guard AND the self principal guard', () => {
    const source = readFileSync(CONTROLLER_SOURCE, 'utf8');
    expect(source).toContain("@Controller('v1/self')");
    expect(source).toContain('TenantGuard');
    expect(source).toContain('SelfPrincipalGuard');
  });
});
