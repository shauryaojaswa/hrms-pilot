/**
 * The tenant's logo in the shell.
 *
 * The claim under test: the logo reaches BOTH ends.
 *
 * The admin interface and the employee interface are the SAME shell
 * (`AppShell`), and the shell draws the mark (`BrandMark`). So the proof is
 * two renders of that shell - one at an administrator's route and one at the
 * employee's own route - and the tenant's logo is in both. The employee route
 * is inside the same root layout, so it inherits the same shell; that last
 * link is asserted on the layout's own source, because it is the framework's
 * guarantee and not this code's.
 */
import { describe, expect, it, vi } from 'vitest';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { existsSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const route = vi.hoisted(() => ({ path: '/payroll' }));

// The shell asks Next where the browser is; a test is not a browser.
vi.mock('next/navigation', () => ({
  usePathname: () => route.path,
  useRouter: () => ({ replace: () => {}, push: () => {}, prefetch: () => {} }),
}));

import { AppShell } from '../src/components/layout/AppShell';
import { BrandMark } from '../src/components/layout/BrandMark';
import { BrandingContext, type Branding } from '../src/components/layout/BrandingContext';

const webRoot = fileURLToPath(new URL('..', import.meta.url));

const BRANDING: Branding = {
  tenantName: 'Acme Manufacturing Pvt Ltd',
  logo: {
    contentType: 'image/png',
    sha256: 'a'.repeat(64),
    sizeBytes: 1234,
    width: 320,
    height: 120,
    fileName: 'logo.png',
  },
  logoSrc: 'blob:the-tenant-logo',
};

function renderShell(path: string, branding?: Branding): string {
  route.path = path;
  return renderToStaticMarkup(
    createElement(AppShell, {
      ...(branding ? { branding } : {}),
      children: createElement('p', null, 'the page'),
    }),
  );
}

describe('the tenant mark', () => {
  it('draws the logo when the tenant has one', () => {
    const markup = renderToStaticMarkup(
      createElement(
        BrandingContext.Provider,
        { value: BRANDING },
        createElement(BrandMark, null),
      ),
    );
    expect(markup).toContain('blob:the-tenant-logo');
    expect(markup).toContain('Acme Manufacturing Pvt Ltd');
  });

  it('falls back to the tenant name when there is no logo', () => {
    const markup = renderToStaticMarkup(
      createElement(
        BrandingContext.Provider,
        { value: { tenantName: 'Acme Manufacturing Pvt Ltd', logo: null, logoSrc: null } },
        createElement(BrandMark, null),
      ),
    );
    expect(markup).not.toContain('<img');
    expect(markup).toContain('Acme Manufacturing Pvt Ltd');
  });

  it('is drawn on the ADMIN route', () => {
    const markup = renderShell('/payroll', BRANDING);
    expect(markup).toContain('blob:the-tenant-logo');
    expect(markup).toContain('Acme Manufacturing Pvt Ltd');
  });

  it('is drawn on the EMPLOYEE route', () => {
    const markup = renderShell('/self', BRANDING);
    expect(markup).toContain('blob:the-tenant-logo');
    expect(markup).toContain('Acme Manufacturing Pvt Ltd');
  });

  it('reaches the employee route through the same shell', () => {
    // The employee route is a page under the app directory, so it is
    // rendered by the root layout - and the root layout is what wraps every
    // route in the shell that draws the mark.
    const layout = readFileSync(`${webRoot}src/app/layout.tsx`, 'utf8');
    // The shell now also receives whether the reader has a session (so it can
    // skip the signed-in chrome), but it is still the one wrapper.
    expect(layout).toContain('<AppShell');
    expect(layout).toContain('</AppShell>');
    expect(existsSync(`${webRoot}src/app/self/page.tsx`)).toBe(true);

    // And the shell itself hands the branding to the chrome that draws it.
    const shell = readFileSync(`${webRoot}src/components/layout/AppShell.tsx`, 'utf8');
    expect(shell).toContain('<Sidebar />');
    expect(shell).toContain('<TopBar');
  });
});
