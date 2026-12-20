import { defineConfig } from 'vitest/config';
import { fileURLToPath } from 'node:url';
const r = (p: string) => fileURLToPath(new URL(p, import.meta.url));
export default defineConfig({
  resolve: {
    alias: {
      '@hrms/money': r('../../packages/money/src/index.ts'),
      '@hrms/payroll-engine': r('../../packages/payroll-engine/src/index.ts'),
      '@hrms/attendance-sheet': r('../../packages/attendance-sheet/src/index.ts'),
    },
  },
  test: {
    root: r('.'),
    include: ['**/*.test.ts'],
    environment: 'node',
    passWithNoTests: false,
    testTimeout: 120_000,
    hookTimeout: 120_000,
    env: { PG_POOL_MAX: '4' },
  },
});
