/**
 * The app must not navigate to /login from /login.
 *
 * The claim under test: a 401 only redirects the reader away when it happens
 * on a page INSIDE the signed-in product, and the list of pages outside it
 * exists in exactly one place.
 *
 * What bit: the request wrapper redirected to /login on any 401 at all,
 * including a 401 earned on /login itself. A public page asks questions a
 * signed-out visitor cannot answer - the tenant's branding, the self-signup
 * switch - so those 401s are ordinary, not a session expiring. The redirect
 * sent the page back to itself: one drive of the deployed app navigated to
 * /login 885 times and fetched /v1/branding 431 times, until the rate limiter
 * answered 429 and even the sign-in button went quiet. It looked like the app
 * was flaky; it was a loop.
 *
 * The second half is what made it hard to see. The list of public pages was
 * written in two files. A guard here and a guard there drift apart, and the
 * redirect is only safe while they agree. So the list has one definition and
 * these tests fail if a second one appears.
 */
import { describe, expect, it } from 'vitest';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { PUBLIC_PATHS, isPublicPath } from '../src/lib/public-paths';

const webRoot = fileURLToPath(new URL('..', import.meta.url));

/** Every .ts/.tsx source file under apps/web/src. */
function sourceFiles(dir: string, out: string[] = []): string[] {
  for (const entry of readdirSync(dir)) {
    const full = join(dir, entry);
    if (statSync(full).isDirectory()) sourceFiles(full, out);
    else if (/\.tsx?$/.test(full)) out.push(full);
  }
  return out;
}

function source(relative: string): string {
  return readFileSync(join(webRoot, 'src', relative), 'utf8');
}

describe('the public reading surface', () => {
  it('matches a public page exactly, never by prefix', () => {
    for (const path of PUBLIC_PATHS) expect(isPublicPath(path)).toBe(true);
  });

  it('does not hand public status to a page inside the product', () => {
    // /privacy is the public notice; /privacy/console is the tenant's own
    // console. Prefix matching let the console render with no navigation at
    // all, to anyone who asked for it.
    expect(isPublicPath('/privacy/console')).toBe(false);
    expect(isPublicPath('/login/reset')).toBe(false);
    expect(isPublicPath('/')).toBe(false);
    expect(isPublicPath('/payroll')).toBe(false);
  });

  it('is safe on a path that is not there at all', () => {
    expect(isPublicPath(null)).toBe(false);
    expect(isPublicPath(undefined)).toBe(false);
    expect(isPublicPath('')).toBe(false);
  });
});

describe('a 401 only redirects from a protected page', () => {
  it('guards the /login redirect with the public list', () => {
    const api = source('lib/api.ts');
    // The one and only redirect to /login, and the condition that gates it.
    const redirects = api.match(/window\.location\.href = '\/login';/g) ?? [];
    expect(redirects).toHaveLength(1);

    const guard = api.match(
      /if \(\s*response\.status === 401[\s\S]*?\) \{\s*window\.location\.href = '\/login';/,
    );
    expect(guard, 'the /login redirect must sit behind a 401 + public-path guard').not.toBeNull();
    expect(guard![0]).toContain('isPublicPath(window.location.pathname)');
  });

  it('asks for branding only where there is a tenant to brand', () => {
    const branding = source('components/layout/BrandingContext.tsx');
    // A public page has nothing to brand and a request from one can only be
    // refused. The refusal is what fed the loop.
    expect(branding).toMatch(/if \(isPublicPath\(pathname\)\) return;/);
  });

  it('keeps the shell on the shared list, not its own copy', () => {
    const shell = source('components/layout/AppShell.tsx');
    expect(shell).toContain("isPublicPath } from '@/lib/public-paths'");
    expect(shell).not.toMatch(/const PUBLIC = \[/);
    expect(shell).toMatch(/const isPublic = isPublicPath\(pathname\);/);
  });
});

describe('the public list has one definition', () => {
  it('is written down in exactly one file', () => {
    const definitions = sourceFiles(join(webRoot, 'src'))
      .filter((file) => /PUBLIC_PATHS\s*=\s*\[/.test(readFileSync(file, 'utf8')))
      .map((file) => relative(webRoot, file).replace(/\\/g, '/'));
    expect(
      definitions,
      'the list of public pages must have one definition - two copies drift, and the redirect is only safe while they agree',
    ).toEqual(['src/lib/public-paths.ts']);
  });
});
