import { NextResponse, type NextRequest } from 'next/server';

/**
 * The Agentic Resource Discovery catalogue.
 *
 * Every identifier carries the host that served it, because an ARD entry is
 * only trustworthy when its publisher part is anchored to the site publishing
 * it. Hard-coding a distribution hostname would break the moment the product
 * is served from a custom domain, so the anchor is taken from the request.
 *
 * The API entry is deliberately described as needing a signed session: this is
 * a payroll product, and a machine-readable catalogue that implied otherwise
 * would be worse than none.
 */
export function GET(request: NextRequest) {
  const rawHost =
    request.headers.get('x-forwarded-host') ??
    request.headers.get('host') ??
    'localhost';

  // The publisher part of a `urn:air` identifier is a host and nothing else:
  // it carries no port. A identifier anchored to `example.com:8443` would not
  // match the site `example.com`, and the entry would be judged unanchored.
  const host = rawHost.split(',')[0]!.trim().toLowerCase().replace(/:\d+$/, '');
  const origin = `https://${host}`;
  const publisher = host;

  const entries = [
    {
      identifier: `urn:air:${publisher}:api:payroll-api`,
      displayName: 'hrlance Payroll API',
      type: 'api',
      description:
        'The tenant-scoped REST API of the hrlance payroll platform: employees, salary versions, attendance, payroll runs, payslips, leave, reconciliation, compliance and the audit trail. Money is integer paise. Every request is resolved to one tenant from the signed session and PostgreSQL row-level security enforces the separation again at the data layer. Mutating calls accept an Idempotency-Key header.',
      mediaType: 'application/json',
      url: `${origin}/v1/`,
    },
    {
      identifier: `urn:air:${publisher}:web:payroll-web`,
      displayName: 'hrlance Payroll Web App',
      type: 'web',
      description:
        'The human-facing application: the dashboard, the employee master, the payroll run console, the payslip view, employee self-service, the manager view, the pre-flight check, the reconciliation workspace, the compliance calendar, the audit trail and the tenant admin screens.',
      mediaType: 'text/html',
      url: `${origin}/`,
    },
    {
      identifier: `urn:air:${publisher}:docs:agent-guide`,
      displayName: 'hrlance Agent Guide (llms.txt)',
      type: 'documentation',
      description:
        'Plain-text guide for AI agents: what the product does, when to use it, the API conventions, how access and tenancy work, and the links to the human pages.',
      mediaType: 'text/plain',
      url: `${origin}/llms.txt`,
    },
    {
      identifier: `urn:air:${publisher}:docs:agent-instructions`,
      displayName: 'hrlance Agent Instructions (agents.md)',
      type: 'documentation',
      description:
        'What an agent may and may not do against this deployment, and what it needs before it can act on a tenant.',
      mediaType: 'text/markdown',
      url: `${origin}/agents.md`,
    },
    {
      identifier: `urn:air:${publisher}:docs:api-contract`,
      displayName: 'hrlance API Contract',
      type: 'documentation',
      description:
        'The frozen API contract the API and the web app are both built against: every endpoint, its request and response shape, its status codes and its error model.',
      mediaType: 'text/markdown',
      url: 'https://github.com/shauryaojaswa/hrms-pilot/blob/main/docs/architecture/API-CONTRACT.md',
    },
  ];

  return NextResponse.json(
    {
      '@context': 'https://agenticresourcediscovery.org/spec/ard-spec/main/context.jsonld',
      version: '1.0.0',
      publisher: {
        name: 'hrlance',
        homepage: origin,
        description:
          'Multi-tenant Human Resources Management System and payroll platform for Indian small and medium businesses.',
      },
      entries,
    },
    {
      headers: {
        'content-type': 'application/json; charset=utf-8',
        'cache-control': 'public, max-age=300',
        // The catalogue describes what this host exposes, so it must not be
        // cached against a different host.
        vary: 'Host',
      },
    },
  );
}
