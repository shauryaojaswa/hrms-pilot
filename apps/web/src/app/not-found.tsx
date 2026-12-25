import Link from 'next/link';

/**
 * The 404.
 *
 * An agent (or a person) that reaches a URL that does not exist gets an
 * explanation, not a blank page: what the product is, and where the real
 * routes are. The routes are given as a Markdown block, because that is what
 * an agent can act on - and every line of it is a route that exists. The
 * dashboard is `/`; there is no `/dashboard`.
 *
 * Two ways out, always: home, and sign in.
 */
export default function NotFound() {
  return (
    // NOT a <main>: the shell already draws the page's <main id="main">, and
    // a second one inside it is a duplicate landmark (axe's
    // landmark-no-duplicate-main) that also buries the real one.
    <div className="mx-auto flex min-h-[70vh] max-w-3xl flex-col justify-center px-6 py-12">
      <h1 className="text-2xl font-semibold">404 - that address does not exist</h1>

      <p className="mt-3 max-w-[75ch] text-sm leading-relaxed">
        The address you asked for is not a page of this product. hrlance is a
        multi-tenant payroll and HR platform for Indian small and medium
        businesses; these are its routes, and everything else needs a signed-in
        session.
      </p>

      <div className="mt-5 flex flex-wrap gap-3">
        <Link
          href="/"
          className="inline-flex min-h-[44px] items-center rounded-lg border border-transparent bg-[var(--accent)] px-4 py-2 text-sm font-medium text-white focus-visible:outline-2 focus-visible:outline-[var(--accent)]"
        >
          Go to the dashboard
        </Link>
        <Link
          href="/login"
          className="inline-flex min-h-[44px] items-center rounded-lg border border-[var(--border)] bg-[var(--surface)] px-4 py-2 text-sm font-medium text-[var(--text)] focus-visible:outline-2 focus-visible:outline-[var(--accent)]"
        >
          Sign in
        </Link>
      </div>

      <pre className="mt-6 overflow-x-auto rounded-lg border border-[var(--border)] bg-[var(--surface)] p-4 text-xs leading-relaxed">
{`## Public
/about                 what this product is
/contact               how to reach a human
/privacy               the privacy notice
/login                 sign in, or redeem an invite code
/llms.txt              the agent guide: API conventions, money format, tenancy
/index.md              this site in Markdown
/.well-known/ard.json  the machine-readable catalogue of what this site exposes

## Signed in
/                      the tenant dashboard
/employees             the employee master and salary versions
/reports/documents     who is missing which document, with downloads
/payroll               payroll runs, approvals and payslips
/attendance            daily presence, the input the payroll prorates against
/leave                 leave requests and balances
/self                  your own home: what needs you, your records
/self/payslips         your payslips and the password that opens them
/self/leave            your leave requests, balances and apply form
/self/attendance       your own attendance days, month by month
/self/tax              your tax declarations: the current one and history
/self/documents        your documents, their verification state and upload
/self/letters          letters to read, download and accept
/manager               direct reports and approvals
/validation            the pre-flight check of a run
/reconciliation        a bank statement against what the run says was due
/compliance            what is due, when, and whether it was filed
/devices               the biometric devices and their attendance feeds
/privacy/console       the tenant's notices, consents and data-subject requests
/audit                 the hash-chained audit trail
/setup                 the tenant's master data
/admin                 tenant administration`}
      </pre>

      <p className="mt-4 text-sm">
        <Link className="text-[var(--accent)] underline" href="/">
          Back to the start
        </Link>{' '}
        ·{' '}
        <Link className="text-[var(--accent)] underline" href="/llms.txt">
          Read the agent guide
        </Link>
      </p>
    </div>
  );
}
