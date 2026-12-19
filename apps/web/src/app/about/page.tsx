/**
 * The public pages.
 *
 * These three are what a person (or an agent) reaches BEFORE signing in, so
 * they must render with no JavaScript at all: the entry page is server
 * rendered, and the content is real - what the product does, who runs it and
 * how it treats data.
 */
const SITE = process.env.NEXT_PUBLIC_SITE_URL ?? 'https://d2fra7jilxrhj8.cloudfront.net';

export default function AboutPage() {
  return (
    <main style={{ maxWidth: '52rem', margin: '0 auto', padding: '3rem 1.5rem', lineHeight: 1.6 }}>
      <h1>About HRMS</h1>

      <p>
        HRMS is a multi-tenant Human Resources Management System and payroll
        platform for Indian small and medium businesses. It computes statutory
        Indian payroll - provident fund, employees&apos; state insurance, professional
        tax, tax deducted at source, labour welfare fund, bonus and gratuity - from
        an employee&apos;s salary structure and their attendance, produces per-employee
        payslips and the statutory exports a filing needs, and keeps every
        tenant&apos;s data separated.
      </p>

      <h2>What it does</h2>
      <ul>
        <li>
          <strong>Payroll.</strong> A run covers one period, is computed
          asynchronously, and moves through draft, computing, computed, pending
          approval, approved and locked. A run is refused while it has blockers,
          and warnings must be acknowledged explicitly. Money is stored as
          integer paise and never as a decimal.
        </li>
        <li>
          <strong>Attendance drives the numbers.</strong> A run is refused when an
          employee has no attendance for the period: presence is never assumed.
        </li>
        <li>
          <strong>Employee self-service and manager approvals,</strong> with
          leave balances and tax declarations on the employee side.
        </li>
        <li>
          <strong>Reconciliation and compliance.</strong> A workspace compares
          what the run says should have been paid against a bank statement, and
          a calendar says what is due, when, and whether it has been filed.
        </li>
        <li>
          <strong>An audit trail that cannot be quietly rewritten.</strong> Every
          action is recorded and the entries are hash-chained, so an edit or a
          deletion breaks the chain visibly.
        </li>
      </ul>

      <h2>Tenancy</h2>
      <p>
        Every request is resolved to one tenant from the signed session. The
        database enforces the separation again: each tenant table carries
        row-level security, and the isolation is proved by a test that
        provisions two tenants and shows that neither can see, count or reach
        the other&apos;s rows.
      </p>

      <h2>Where the data lives</h2>
      <p>
        Payroll data is stored in India, in the Mumbai region
        (ap-south-1), in an encrypted PostgreSQL instance reachable only from
        inside the deployment&apos;s own network.
      </p>

      <h2>For AI agents</h2>
      <p>
        An agent that wants to use this product should read{' '}
        <a href="/llms.txt">/llms.txt</a> - it describes the API conventions,
        the money format, the tenancy rules and the links to the documentation.
        The machine-readable catalogue of what this site exposes is at{' '}
        <a href="/.well-known/ard.json">/.well-known/ard.json</a>.
      </p>

      <h2>Contact</h2>
      <p>
        See the <a href="/contact">contact page</a>, or read the{' '}
        <a href="/privacy">privacy notice</a> for what the product stores and
        why.
      </p>
    </main>
  );
}
