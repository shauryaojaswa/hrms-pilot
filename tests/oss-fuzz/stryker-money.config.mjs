/**
 * Stryker mutation-testing configuration for money arithmetic.
 *
 * Scope is intentionally bounded to the pure money modules:
 *   - packages/money/src/index.ts        (Decimal money primitives)
 *   - packages/importers/src/money.ts    (import cell parser, exact BigInt paise)
 *
 * The lead can override the scope on the CLI, e.g.:
 *   npx stryker run tests/oss-fuzz/stryker-money.config.mjs \
 *     --mutate packages/importers/src/money.ts
 *
 * `thresholds.break` is 0 on purpose: Stryker must always exit 0 so the
 * mutation score can be read honestly from the JSON report rather than
 * being masked by a build-breaking threshold.
 *
 * `tempDirName` is omitted so Stryker uses its default `.stryker-tmp` in cwd
 * (safe when cwd is a root-owned writable source checkout on Fargate).
 */
export default {
  packageManager: 'npm',
  testRunner: 'vitest',
  plugins: ['@stryker-mutator/vitest-runner'],
  vitest: {
    configFile: 'vitest.config.ts',
    related: true,
  },
  mutate: ['packages/importers/src/money.ts', 'packages/money/src/index.ts'],
  reporters: ['progress', 'clear-text', 'json'],
  jsonReporter: {
    fileName: '/tmp/stryker-report.json',
  },
  concurrency: 2,
  timeoutMS: 20000,
  timeoutFactor: 2,
  thresholds: {
    high: 80,
    low: 60,
    break: 0,
  },
  allowConsoleColors: false,
};
