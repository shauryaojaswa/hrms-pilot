import Link from 'next/link';
import { DashboardClient } from './dashboard-client';
import { sessionState } from '@/lib/server-session';

/**
 * The entry page.
 *
 * Two things are true here and the page has to satisfy both:
 *
 *  1. A SIGNED-IN user must land on their dashboard, exactly as before.
 *  2. An agent (or a person, or a crawler) that does NOT run JavaScript must
 *     still read something real.
 *
 * The dashboard is a client component: its numbers come from the API with the
 * session cookie, so it cannot be rendered on the server. But the ENTRY page
 * can be - and it must be, because the first thing a visitor (or an agent)
 * sees is otherwise an empty shell that says "hrlance Loading".
 *
 * So the server renders a static, honest description of the product with its
 * routes, and hands the dashboard to the client. A signed-in browser replaces
 * the description with the dashboard the moment its JavaScript runs; an agent
 * that never runs JavaScript reads the description.
 */
export default async function Home() {
  const { hasSession } = await sessionState();

  if (hasSession) {
    return (
      <>
        {/*
          For a reader with NO JavaScript: what this is, and where to go. It
          lives in <noscript> on purpose - a signed-in browser must see one
          heading (the dashboard's own) and none of the product description
          that exists for crawlers and agents. Rendered as normal content it
          gave the dashboard two <h1>s and leaked "needs JavaScript" copy into
          a product that is working fine.
        */}
        <noscript>
          <section
            style={{
              maxWidth: '52rem',
              margin: '0 auto',
              padding: '2.5rem 1.5rem 1rem',
              lineHeight: 1.6,
            }}
          >
            <h1>hrlance - payroll and HR for Indian SMEs</h1>
            <p>
              This is the tenant dashboard of hrlance, a multi-tenant payroll and HR
              platform for Indian small and medium businesses. It computes
              statutory Indian payroll - provident fund, employees' state
              insurance, professional tax, tax deducted at source, labour welfare
              fund, bonus and gratuity - from each employee's salary structure and
              their attendance, and produces the payslips and the statutory exports
              a filing needs.
            </p>
            <p>
              The dashboard below is loaded from the API with your session, so it
              needs JavaScript. Without it, the routes here are the product.
            </p>
          </section>
        </noscript>
        <DashboardClient />
      </>
    );
  }

  return (
    <main style={{ maxWidth: '52rem', margin: '0 auto', padding: '3rem 1.5rem', lineHeight: 1.6 }}>
      <h1>hrlance - payroll and HR for Indian SMEs</h1>

      <p>
        hrlance is a multi-tenant Human Resources Management System and payroll
        platform for Indian small and medium businesses. It computes statutory
        Indian payroll - provident fund, employees’ state insurance,
        professional tax, tax deducted at source, labour welfare fund, bonus and
        gratuity - from each employee’s salary structure and their attendance,
        produces per-employee payslips and the statutory exports a filing needs,
        and keeps every tenant’s data separated.
      </p>

      <h2>Sign in</h2>
      <p>
        The application is a signed-in product - it is a payroll system of
        record. Sign in with the work account your administrator gave you:
      </p>
      <p>
        <Link href="/login">/login</Link>
      </p>

      <h2>What it does</h2>
      <ul>
        <li>
          <strong>Payroll runs</strong> that move through draft, computing,
          computed, pending approval, approved and locked - refused while they
          have blockers, and with warnings that must be acknowledged. Money is
          stored as integer paise.
        </li>
        <li>
          <strong>Attendance-driven proration.</strong> A run is refused when an
          employee has no attendance for the period: presence is never assumed.
        </li>
        <li>
          <strong>Employee self-service, manager approvals,</strong> bank
          reconciliation, a compliance calendar, and a hash-chained audit trail.
        </li>
      </ul>

      <h2>Tenancy</h2>
      <p>
        Every request is resolved to one tenant from the signed session, and
        PostgreSQL row-level security enforces the separation again at the data
        layer. There is no header a caller can use to reach another tenant’s
        rows.
      </p>

      <h2>For AI agents</h2>
      <p>
        Read <Link href="/llms.txt">/llms.txt</Link> first: it describes the API
        conventions, the money format, the tenancy rules and the links to the
        documentation. What an agent may and may not do here is at{' '}
        <Link href="/agents.md">/agents.md</Link>, and the machine-readable
        catalogue of what this site exposes is at{' '}
        <Link href="/.well-known/ard.json">/.well-known/ard.json</Link>.
      </p>

      <h2>Human pages</h2>
      <ul>
        <li>
          <Link href="/about">About</Link>
        </li>
        <li>
          <Link href="/contact">Contact</Link>
        </li>
        <li>
          <Link href="/privacy">Privacy notice</Link>
        </li>
      </ul>
    </main>
  );
}
