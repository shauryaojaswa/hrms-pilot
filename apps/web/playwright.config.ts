import { defineConfig, devices } from '@playwright/test';

export default defineConfig({
  testDir: './e2e',
  snapshotPathTemplate: '{testDir}/__screenshots__/{arg}{ext}',
  fullyParallel: false,
  // Two workers, not the default (half the CPUs). Four browser workers plus
  // the API, the web server, Postgres and the payroll worker oversubscribe an
  // 8 GB machine, and the journeys then fail on timing - which reads as a
  // product bug and is not one. A reliable suite is the evidence; a flaky one
  // is not.
  //
  // E2E_WORKERS makes it tunable: the isolation proof runs TWO suites at the
  // same time, and on this box that is two browsers per suite too many - so
  // the proof runs one worker each.
  workers: Number(process.env.E2E_WORKERS ?? 2),
  retries: 0,
  timeout: 120_000,
  reporter: [['list']],
  globalSetup: './e2e/global-setup.ts',
  globalTeardown: './e2e/global-teardown.ts',
  use: {
    baseURL: 'http://localhost:3001',
    trace: 'on-first-retry',
    screenshot: 'only-on-failure',
    video: 'retain-on-failure',
    headless: true,
  },
  projects: [
    { name: 'chromium', use: { ...devices['Desktop Chrome'] } },
  ],
  webServer: [
    {
      command: 'npm run start -w @hrms/api',
      url: 'http://localhost:3000/health',
      reuseExistingServer: true,
      timeout: 120_000,
      cwd: '../..',
      // The journeys sign in through the DEV path (tenant/user/roles in
      // localStorage), so the API has to accept those headers. This is read
      // at RUNTIME by the API's config.
      env: { ...process.env, AUTH_MODE: 'dev' },
    },
    {
      // A production build, not the dev server: during development Next
      // recompiles chunks in place, and a page that loads mid-recompile gets a
      // stale chunk (404) and never hydrates — which looks exactly like a
      // product bug ("the button does nothing").
      //
      // The build is single-flight (e2e/ensure-web.mjs): two suites at the
      // same time must not both write the same .next directory, and a suite
      // must never test a bundle older than the sources.
      command: 'node apps/web/e2e/ensure-web.mjs && npm run start -w @hrms/web',
      url: 'http://localhost:3001',
      reuseExistingServer: true,
      timeout: 300_000,
      cwd: '../..',
      // NEXT_PUBLIC_AUTH_MODE is baked into the BUNDLE at build time and read
      // at RUNTIME by the server, so both have to be `dev` here. A build made
      // for a deployment (`jwt`) is a different bundle with a different
      // sign-in page, and the journeys time out waiting for a field that is
      // not there.
      env: { ...process.env, NEXT_PUBLIC_AUTH_MODE: 'dev' },
    },
  ],
});