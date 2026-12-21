import { defineConfig } from 'vitest/config';
import { fileURLToPath } from 'node:url';

const r = (p: string) => fileURLToPath(new URL(p, import.meta.url));

export default defineConfig({
  // The web app's TSX is compiled by Next with the automatic JSX runtime;
  // vitest has to compile it the same way, or a component that never
  // imports React fails to render.
  esbuild: {
    jsx: 'automatic',
  },
  resolve: {
    alias: {
      '@hrms/money': r('./packages/money/src/index.ts'),
      '@hrms/payroll-engine': r('./packages/payroll-engine/src/index.ts'),
      '@hrms/attendance-sheet': r('./packages/attendance-sheet/src/index.ts'),
      // The web app's own "@/..." imports, so a test can reach a component
      // without a bundler. It is LAST on purpose: the "@hrms/..." packages
      // are matched first.
      '@': r('./apps/web/src'),
    },
  },
  test: {
    include: ['packages/**/test/**/*.test.ts', 'apps/**/test/**/*.test.ts'],
    environment: 'node',
    // Payroll is a zero-defect domain: no snapshot updates, no skipped tests.
    passWithNoTests: false,
    testTimeout: 30_000,
    hookTimeout: 30_000,
    env: {
      // Every test file creates its own Nest application, and every
      // application opens its own connection pool. With the production default
      // of 50, a suite of fifty files can ask Postgres for 2,500 connections
      // against a server whose max_connections is 100 - and the tests then
      // fail with "too many clients already", which reads like a product
      // failure and is not one. A test needs a handful of connections.
      PG_POOL_MAX: '4',
    },
  },
});
