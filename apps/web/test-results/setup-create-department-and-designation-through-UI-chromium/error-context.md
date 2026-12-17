# Instructions

- Following Playwright test failed.
- Explain why, be concise, respect Playwright best practices.
- Provide a snippet of code with the fix, if possible.

# Test info

- Name: setup.spec.ts >> create department and designation through UI
- Location: e2e\setup.spec.ts:4:1

# Error details

```
Test timeout of 120000ms exceeded.
```

```
Error: page.waitForURL: Test timeout of 120000ms exceeded.
=========================== logs ===========================
waiting for navigation to "/" until "load"
============================================================
```

# Page snapshot

```yaml
- generic [ref=e1]:
  - generic [ref=e3]:
    - heading "Sign in" [level=1] [ref=e4]
    - paragraph [ref=e5]: "Dev mode: provide tenant and user IDs. Cognito replaces this in production."
    - generic [ref=e6]:
      - generic [ref=e7]:
        - generic [ref=e8]: Tenant UUID
        - textbox "Tenant UUID" [ref=e9]:
          - /placeholder: 00000000-0000-0000-0000-000000000000
          - text: e9271148-ef9d-4479-b227-577bc3cdf088
      - generic [ref=e10]:
        - generic [ref=e11]: User UUID
        - textbox "User UUID" [ref=e12]:
          - /placeholder: 00000000-0000-0000-0000-000000000000
          - text: b4f05947-1d45-4cbf-8c41-35478787ac5b
      - generic [ref=e13]:
        - generic [ref=e14]: Roles (comma separated)
        - textbox "Roles (comma separated)" [ref=e15]: hr.view,hr.write,payroll.view,payroll.run,payroll.approve,payroll.rules.publish,payroll.export,payroll.bank
      - button "Sign in" [active] [ref=e16]
  - button "Open Next.js Dev Tools" [ref=e22] [cursor=pointer]
  - alert [ref=e26]
```

# Test source

```ts
  1  | import { readFileSync } from 'node:fs';
  2  | import { join } from 'node:path';
  3  | import type { Page } from '@playwright/test';
  4  | 
  5  | export interface TestContext {
  6  |   tenantId: string;
  7  |   userId: string;
  8  |   roles: string;
  9  |   legalEntityId: string;
  10 |   locationId: string;
  11 | }
  12 | 
  13 | export function loadContext(): TestContext {
  14 |   const raw = readFileSync(join(__dirname, '.test-context.json'), 'utf8');
  15 |   return JSON.parse(raw) as TestContext;
  16 | }
  17 | 
  18 | export async function login(page: Page, ctx: TestContext) {
  19 |   await page.goto('/login');
  20 |   await page.getByLabel('Tenant UUID').fill(ctx.tenantId);
  21 |   await page.getByLabel('User UUID').fill(ctx.userId);
  22 |   await page.getByLabel('Roles (comma separated)').fill(ctx.roles);
  23 |   await page.getByRole('button', { name: 'Sign in' }).click();
> 24 |   await page.waitForURL('/');
     |              ^ Error: page.waitForURL: Test timeout of 120000ms exceeded.
  25 | }
  26 | 
  27 | export async function logout(page: Page) {
  28 |   // clear storage
  29 |   await page.evaluate(() => {
  30 |     localStorage.clear();
  31 |   });
  32 |   await page.goto('/login');
  33 | }
```