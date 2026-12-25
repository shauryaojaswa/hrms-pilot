/**
 * Pure unit guard: site brand is `hrlance` and public canonical URLs point to
 * `https://hrlance.in` (never a leftover test CloudFront hostname).
 * Offline, file-based — no DOM, no network, no DB.
 */
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const here = path.dirname(fileURLToPath(import.meta.url)); // apps/web/test
const webRoot = path.resolve(here, '..');
const read = (rel: string) => readFileSync(path.join(webRoot, rel), 'utf8');

describe('hrlance brand and domain static contract', () => {
  it('BrandMark and BrandingContext default brand fallback is hrlance', () => {
    expect(read('src/components/layout/BrandMark.tsx')).toContain("branding.tenantName || 'hrlance'");
    expect(read('src/components/layout/BrandingContext.tsx')).toContain("tenantName: 'hrlance'");
    expect(read('src/app/login/page.tsx')).toContain("branding.tenantName !== 'hrlance'");
  });

  it('page title, metadata, JSON-LD and OpenGraph carry hrlance and no HRMS brand literal', () => {
    const layout = read('src/app/layout.tsx');
    expect(layout).toContain("title: 'hrlance - payroll and HR for Indian SMEs'");
    expect(layout).toContain("applicationName: 'hrlance'");
    expect(layout).toContain("siteName: 'hrlance'");
    expect(layout).toContain("const DEFAULT_SITE = 'https://hrlance.in';");
    expect(layout).not.toContain('HRMS');
    const home = read('src/app/page.tsx');
    expect(home).toContain('<h1>hrlance - payroll and HR for Indian SMEs</h1>');
    expect(read('src/app/about/page.tsx')).toContain('<h1>About hrlance</h1>');
    expect(read('src/app/ard-manifest/route.ts')).not.toContain('HRMS');
  });

  it('sitemap.xml, robots.txt and agent text files use https://hrlance.in and hrlance brand', () => {
    const sitemap = read('public/sitemap.xml');
    const locs = [...sitemap.matchAll(/<loc>([^<]+)<\/loc>/g)].map((m) => m[1]);
    expect(locs.length).toBeGreaterThanOrEqual(5);
    for (const u of locs) expect(u.startsWith('https://hrlance.in')).toBe(true);
    expect(sitemap).not.toContain('cloudfront.net');
    expect(read('public/robots.txt')).toContain('Sitemap: https://hrlance.in/sitemap.xml');
    expect(read('public/llms.txt').startsWith('# hrlance —')).toBe(true);
    expect(read('public/index.md').startsWith('# hrlance -')).toBe(true);
    expect(read('public/agents.md').startsWith('# hrlance')).toBe(true);
  });
});
