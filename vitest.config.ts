import { defineConfig } from 'vitest/config';
import { fileURLToPath } from 'node:url';

const r = (p: string) => fileURLToPath(new URL(p, import.meta.url));

export default defineConfig({
  resolve: {
    alias: {
      '@hrms/money': r('./packages/money/src/index.ts'),
      '@hrms/payroll-engine': r('./packages/payroll-engine/src/index.ts'),
      '@hrms/attendance-sheet': r('./packages/attendance-sheet/src/index.ts'),
    },
  },
  test: {
    include: ['packages/**/test/**/*.test.ts', 'apps/**/test/**/*.test.ts'],
    environment: 'node',
    // Payroll is a zero-defect domain: no snapshot updates, no skipped tests.
    passWithNoTests: false,
    testTimeout: 30_000,
    hookTimeout: 30_000,
  },
});
