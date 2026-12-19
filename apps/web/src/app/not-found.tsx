import Link from 'next/link';

/**
 * The 404.
 *
 * An agent (or a person) that reaches a URL that does not exist gets an
 * explanation, not a blank page: what the product is, and where the real
 * routes are. The routes are given as a Markdown block, because that is what
 * an agent can act on.
 */
export default function NotFound() {
  return (
    <main style={{ maxWidth: '52rem', margin: '0 auto', padding: '3rem 1.5rem', lineHeight: 1.6 }}>
      <h1>404 - that address does not exist</h1>

      <p>
        The address you asked for is not a page of this product. HRMS is a
        multi-tenant payroll and HR platform for Indian small and medium
        businesses; these are its routes, and everything else needs a signed-in
        session.
      </p>

      <pre
        style={{
          background: 'var(--surface, #fff)',
          border: '1px solid var(--border, #e4e7ec)',
          borderRadius: 8,
          padding: '1rem',
          overflowX: 'auto',
          fontSize: '0.85rem',
        }}
      >
{`## Public
/about                 what this product is
/contact               how to reach a human
/privacy               the privacy notice
/llms.txt              the agent guide: API conventions, money format, tenancy
/index.md              this site in Markdown
/.well-known/ard.json  the machine-readable catalogue of what this site exposes

## Signed in
/dashboard             the tenant dashboard
/employees             the employee master and salary versions
/payroll               payroll runs, approvals and payslips
/attendance            daily presence, the input the payroll prorates against
/leave                 leave requests and balances
/self                 the employee's own payslips, leave and declarations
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

      <p>
        <Link href="/">Back to the start</Link> &middot;{' '}
        <Link href="/llms.txt">Read the agent guide</Link>
      </p>
    </main>
  );
}
