import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { SessionRequired } from '../src/components/layout/SessionRequired';

/**
 * Unauthenticated visitors to product routes must see a styled sign-in card
 * (not bare HTML tags flattened by preflight), with agent notes collapsed in
 * a closed <details> so people get the sign-in action first.
 */
describe('SessionRequired sign-in card', () => {
  it('renders a styled card with one h1, a primary /login CTA and collapsed agent notes for /companies', () => {
    const html = renderToStaticMarkup(React.createElement(SessionRequired, { pathname: '/companies' }));
    expect(html).toContain('card');
    expect(html.match(/<h1\b/g)?.length ?? 0).toBe(1);
    expect(html).toContain('Companies');
    expect(html).toContain('This screen needs a signed-in session.');
    expect(html).toContain('Sign in with your work account');
    expect(html).toContain('href="/login"');
    expect(html).toContain('<details');
    expect(html).not.toContain('<details open');
    // Agent guidance lives inside the collapsed details block, after the CTA
    const detailsIdx = html.indexOf('<details');
    const agentIdx = html.indexOf('What an agent should do here');
    const ctaIdx = html.indexOf('Sign in with your work account');
    expect(ctaIdx).toBeGreaterThan(-1);
    expect(ctaIdx).toBeLessThan(detailsIdx);
    expect(detailsIdx).toBeLessThan(agentIdx);
  });

  it('renders generic fallback for routes not in DESCRIPTIONS with zero bare unstyled main-only markup', () => {
    const html = renderToStaticMarkup(React.createElement(SessionRequired, { pathname: '/some-product-route' }));
    expect(html).toContain('<main');
    expect(html).toContain('card');
    expect(html).toContain('Sign in with your work account');
  });
});
