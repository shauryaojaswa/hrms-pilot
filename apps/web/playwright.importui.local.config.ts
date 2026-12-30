import { defineConfig, devices } from '@playwright/test';
import { join } from 'node:path';

const WEB_DIR = join(process.cwd(), 'apps', 'web');
const E2E_DIR = join(WEB_DIR, 'e2e');

export default defineConfig({
  testDir: E2E_DIR,
  fullyParallel: false,
  workers: 1,
  retries: 0,
  timeout: 120_000,
  reporter: [['list']],
  globalSetup: join(E2E_DIR, 'global-setup.ts'),
  globalTeardown: join(E2E_DIR, 'global-teardown.ts'),
  outputDir: join(WEB_DIR, 'test-results-local'),
  use: {
    baseURL: 'http://localhost:3322',
    trace: 'off',
    screenshot: 'only-on-failure',
    video: 'off',
    headless: true,
  },
  projects: [{ name: 'chromium', use: { ...devices['Desktop Chrome'] } }],
  webServer: [
    {
      command: 'npm run start -w @hrms/api',
      url: 'http://localhost:3323/health',
      reuseExistingServer: false,
      timeout: 120_000,
      cwd: join(process.cwd()),
      env: {
        ...process.env,
        PORT: '3323',
        AUTH_MODE: 'dev',
        DATABASE_URL: 'postgres://postgres@127.0.0.1:55462/hrms',
        APP_DATABASE_URL: 'postgres://hrms_app:hrms_app_dev_only@127.0.0.1:55462/hrms',
      },
    },
    {
      command: 'node apps/web/e2e/ensure-web.mjs && npm run start -w @hrms/web -- -p 3322',
      url: 'http://localhost:3322',
      reuseExistingServer: false,
      timeout: 420_000,
      cwd: join(process.cwd()),
      env: {
        ...process.env,
        PORT: '3322',
        NEXT_PUBLIC_AUTH_MODE: 'dev',
        NEXT_PUBLIC_API_BASE_URL: 'http://localhost:3323',
      },
    },
  ],
});
