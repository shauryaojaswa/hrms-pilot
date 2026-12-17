import { defineConfig, devices } from '@playwright/test';

export default defineConfig({
  testDir: './e2e',
  fullyParallel: false,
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
    },
    {
      // A production build, not the dev server: during development Next
      // recompiles chunks in place, and a page that loads mid-recompile gets a
      // stale chunk (404) and never hydrates — which looks exactly like a
      // product bug ("the button does nothing").
      command: 'npm run build -w @hrms/web && npm run start -w @hrms/web',
      url: 'http://localhost:3001',
      reuseExistingServer: true,
      timeout: 300_000,
      cwd: '../..',
    },
  ],
});