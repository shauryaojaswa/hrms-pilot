import { NextResponse, type NextRequest } from 'next/server';

/**
 * The edge of the web app.
 *
 * Everything here exists so that a reader who is not a browser - an agent, a
 * crawler, a script - gets a real answer rather than an empty shell:
 *
 *  1. The request path is echoed into `x-pathname`, because a layout cannot see
 *     the path any other way, and the layout has to decide whether to draw the
 *     signed-in chrome and whether the route needs a session.
 *
 *  2. Content negotiation on the entry page. A client that asks for Markdown
 *     gets `/index.md` - the same page as prose - and both responses say
 *     `Vary: Accept`, so a cache never hands the prose to a browser or the
 *     HTML to an agent.
 *
 *  3. The same negotiation on a 404. A browser gets the HTML error page; a
 *     client that asked for Markdown gets a Markdown explanation. Serving one
 *     format to everyone would be wrong for one of them.
 *
 *  4. `/.well-known/ard.json` is rewritten to a route handler, because Next.js
 *     cannot address a segment that starts with a dot, and the catalogue's
 *     identifiers have to be anchored to whatever host actually answers.
 */

/**
 * Top-level route segments the product actually serves.
 *
 * A request whose first segment is not one of these has no page behind it, so
 * a Markdown client asking for it gets the Markdown 404 below. Keep this in
 * step with `apps/web/src/app` - the list is the directory names.
 */
const ROUTE_SEGMENTS = new Set([
  'about',
  'admin',
  'ard-manifest',
  'attendance',
  'audit',
  'auth',
  'companies',
  'compliance',
  'contact',
  'devices',
  'employees',
  'leave',
  'login',
  'manager',
  'onboarding',
  'payroll',
  'privacy',
  'reports',
  'reconciliation',
  'self',
  'setup',
  'validation',
]);

/**
 * The Markdown documents published at the root, and the well-known documents.
 * A request for one of these is a request for a file, not a page, so it is
 * answered (or 404'd) by the file server rather than by the negotiation below.
 */
const ROOT_DOCUMENTS = new Set([
  '/index.md',
  '/llms.txt',
  '/llms.md',
  '/llms-full.txt',
  '/agents.md',
  '/agent.md',
  '/auth.md',
  '/api.md',
  '/skill.md',
  '/developer.md',
  '/developers.md',
  '/pricing.md',
  '/robots.txt',
  '/sitemap.xml',
]);

const MARKDOWN_404 = `# 404 - that address does not exist

The address you asked for is not a page of this product.

hrlance is a multi-tenant HR and payroll platform for Indian small and medium
businesses. It computes statutory Indian payroll from each employee's salary
structure and their attendance, produces payslips and statutory exports, and
keeps every tenant's data separated with PostgreSQL row-level security.

## What is here

- /about - what this product is
- /contact - how to reach a human
- /privacy - the privacy notice
- /llms.txt - the agent guide: API conventions, the money format, the tenancy rules
- /agents.md - what an agent may and may not do on this deployment
- /.well-known/ard.json - the machine-readable catalogue of what this site exposes

Everything else needs a signed-in session: this is a payroll system of record.
`;

export function middleware(request: NextRequest) {
  const { pathname } = request.nextUrl;
  const accept = request.headers.get('accept') ?? '';

  // The well-known catalogue lives behind a route handler so its identifiers
  // are anchored to the host that actually answered.
  if (pathname === '/.well-known/ard.json') {
    return NextResponse.rewrite(new URL('/ard-manifest', request.url), {
      request: { headers: withHeader(request, 'x-pathname', pathname) },
    });
  }

  const wantsHtml = /\btext\/html\b/i.test(accept);
  const wantsMarkdown = /\btext\/markdown\b/i.test(accept) || /\btext\/plain\b/i.test(accept);
  const prefersMarkdown = wantsMarkdown && !wantsHtml;

  if (pathname === '/' && prefersMarkdown) {
    const response = NextResponse.rewrite(new URL('/index.md', request.url), {
      request: { headers: withHeader(request, 'x-pathname', pathname) },
    });
    response.headers.set('Vary', 'Accept');
    return response;
  }

  // A Markdown client asking for an address with no page behind it gets a
  // Markdown answer. The same request from a browser falls through to Next's
  // HTML 404, which is what a browser should see.
  if (prefersMarkdown && isAddressWithoutPage(pathname)) {
    return new NextResponse(MARKDOWN_404, {
      status: 404,
      headers: {
        'content-type': 'text/markdown; charset=utf-8',
        vary: 'Accept',
        'cache-control': 'no-store',
      },
    });
  }

  const response = NextResponse.next({
    request: { headers: withHeader(request, 'x-pathname', pathname) },
  });
  addVaryAccept(response);
  return response;
}

/**
 * Say that the response depends on `Accept`.
 *
 * Next.js adds its own `Vary` for the router state headers and would drop this
 * one if it were simply assigned, so it is appended instead. Without it a
 * shared cache is entitled to hand the Markdown rendering of a page to a
 * browser, or the HTML rendering to an agent - which is exactly the failure
 * content negotiation is supposed to prevent.
 */
function addVaryAccept(response: NextResponse): void {
  const vary = response.headers.get('vary');
  const parts = (vary ?? '')
    .split(',')
    .map((v) => v.trim())
    .filter(Boolean);
  if (!parts.some((v) => v.toLowerCase() === 'accept')) parts.push('Accept');
  response.headers.set('Vary', parts.join(', '));
}

/**
 * Whether this address has no page behind it: a document we publish, or a
 * first segment that is not a route of the product.
 */
function isAddressWithoutPage(pathname: string): boolean {
  if (ROOT_DOCUMENTS.has(pathname)) return false;
  if (pathname.startsWith('/.well-known/') || pathname.startsWith('/_next/')) return false;

  // Anything that looks like a file is the file server's business.
  const last = pathname.split('/').filter(Boolean).at(-1) ?? '';
  if (last.includes('.')) return false;

  const [first] = pathname.split('/').filter(Boolean);
  return !first || !ROUTE_SEGMENTS.has(first);
}

function withHeader(request: NextRequest, name: string, value: string): Headers {
  const headers = new Headers(request.headers);
  headers.set(name, value);
  return headers;
}

export const config = {
  // Everything except the build's own assets.
  matcher: ['/((?!_next/static|_next/image|favicon.ico).*)'],
};
