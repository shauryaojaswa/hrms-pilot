import Link from 'next/link';

/**
 * What an unauthenticated reader sees at a route that belongs to the product.
 *
 * Styled as a clean sign-in card (bare HTML tags under Tailwind preflight used
 * to collapse into an unstyled wall of text with agent instructions in front of
 * people). Agent-only guidance stays in the DOM inside a collapsed disclosure
 * so humans get a clear action first and machines still get the contract.
 */
const DESCRIPTIONS: Record<string, { title: string; body: string }> = {
  '/companies': {
    title: 'Companies',
    body:
      'View the companies you administer, switch between them, and create new companies with their legal entity, work locations and payroll setup.',
  },
  '/reports/documents': {
    title: 'Missing documents report',
    body:
      'A live report of which employees are missing which required documents, or hold unverified, rejected, expired or withdrawn documents. It compares the company’s document checklist against the employees and the documents on file each time it runs, with Excel, PDF and CSV downloads.',
  },
  '/client': {
    title: 'My Company',
    body: 'Your company home: the company you belong to, your access level, and quick links to the employee and payroll sections your login can open.',
  },
  '/employees': {
    title: 'Employees',
    body:
      'The employee master: employee codes, names, dates of joining, status, work location and annual CTC, together with the versioned salary structures a payroll run is computed from. A salary version carries an effective-from date, and a run refuses to start for an employee who has none covering the period.',
  },
  '/payroll': {
    title: 'Payroll',
    body:
      'The payroll run console. A run covers one period and moves through draft, computing, computed, pending approval, approved and locked. A run is refused while it has blockers - a missing salary version, an employee with no attendance for the period - and warnings must be acknowledged by name. Money is stored as integer paise and never as a decimal.',
  },
  '/attendance': {
    title: 'Attendance',
    body:
      'Daily presence per employee, the input the payroll engine prorates against. Attendance can be imported from a file or fed from a biometric device. A payroll run is REFUSED when an employee has no attendance rows for the period: presence is never assumed.',
  },
  '/leave': {
    title: 'Leave',
    body:
      'Leave requests, approvals and balances. A leave request that spans a payroll period changes what that period owes, so it is recorded with its approval rather than applied silently.',
  },
  '/self': {
    title: 'Employee self-service',
    body:
      'What one employee sees of their own record: their payslips with the statutory breakdown, their leave balance, and their tax declarations. Nothing here reaches another employee.',
  },
  '/manager': {
    title: 'My team',
    body:
      'Direct reports and the approvals waiting on them. A manager sees their own reports and nothing else.',
  },
  '/validation': {
    title: 'Pre-flight check',
    body:
      'The blockers and warnings of a payroll run before it is computed. A blocker is a refusal: the run cannot be approved while one stands. A warning is a fact the approver must acknowledge explicitly.',
  },
  '/reconciliation': {
    title: 'Reconciliation',
    body:
      'Compares a bank statement against what a payroll run says should have been paid, per employee, and reports what does not match.',
  },
  '/compliance': {
    title: 'Compliance calendar',
    body:
      'What statutory payment or filing is due, when it is due, and whether it has been filed: provident fund, employees’ state insurance, professional tax, tax deducted at source and the labour welfare fund.',
  },
  '/devices': {
    title: 'Biometric devices',
    body:
      'The attendance devices feeding this tenant, their last contact, and the punches they have reported.',
  },
  '/audit': {
    title: 'Audit trail',
    body:
      'Every action taken in this tenant, recorded in an append-only log whose entries are hash-chained. An edit or a deletion breaks the chain visibly, so a rewrite cannot be hidden.',
  },
  '/setup': {
    title: 'Master data',
    body:
      'The tenant’s departments, designations, legal entities, work locations and shifts - the structure payroll is organised around.',
  },
  '/admin': {
    title: 'Tenant administration',
    body:
      'Roles, users and the tenant’s effective-dated payroll configuration.',
  },
  '/privacy/console': {
    title: 'Privacy console',
    body:
      'The notices this tenant has published, the consent recorded against each one, and the data-subject requests raised and resolved. Every withdrawal and every erasure is recorded with its reason in the audit trail.',
  },
  '/onboarding': {
    title: 'Onboarding',
    body:
      'The guided setup of a new tenant: its legal entity, its payroll configuration and its first employees.',
  },
};

const FALLBACK = {
  title: 'hrlance',
  body:
    'This route belongs to hrlance, a multi-tenant Human Resources Management System and payroll platform for Indian small and medium businesses. It needs a signed-in session.',
};

export function SessionRequired({ pathname }: { pathname: string }) {
  const entry = DESCRIPTIONS[pathname] ?? FALLBACK;

  return (
    <main id="main" className="mx-auto flex min-h-screen w-full max-w-lg flex-col justify-center px-4 py-10">
      <section className="card p-6 sm:p-8" aria-labelledby="session-required-title">
        <div className="mb-4 flex items-center gap-3">
          <span
            aria-hidden
            className="inline-flex h-10 w-10 items-center justify-center rounded-lg bg-[var(--accent)] text-lg font-bold text-white"
          >
            ₹
          </span>
          <span className="text-sm font-semibold text-[var(--text)]">hrlance</span>
        </div>

        <h1 id="session-required-title" className="text-xl font-semibold text-[var(--text)]">{entry.title}</h1>
        <p className="mt-2 text-sm text-[var(--muted)]">{entry.body}</p>

        <div className="mt-5 rounded-lg border border-[var(--info-border)] bg-[var(--info-bg)] p-4">
          <p className="text-sm font-medium text-[var(--info-text)]">
            <strong>This screen needs a signed-in session.</strong>
          </p>
          <p className="mt-1 text-xs text-[var(--info-text)]">
            Sign in with the work account your administrator gave you. There is no self-service signup: each company is provisioned with its own legal entity and statutory configuration.
          </p>
        </div>

        <div className="mt-6">
          <Link
            href="/login"
            className="inline-flex min-h-[44px] w-full items-center justify-center rounded-lg bg-[var(--accent)] px-4 py-2 text-sm font-medium text-white hover:opacity-90 focus-visible:outline-2 focus-visible:outline-[var(--accent)]"
          >
            Sign in with your work account
          </Link>
        </div>

        <nav aria-label="Public pages" className="mt-6 flex flex-wrap items-center justify-center gap-x-4 gap-y-2 border-t border-[var(--border)] pt-4 text-xs text-[var(--muted)]">
          <Link href="/about" className="hover:text-[var(--text)] hover:underline">About</Link>
          <Link href="/contact" className="hover:text-[var(--text)] hover:underline">Contact</Link>
          <Link href="/privacy" className="hover:text-[var(--text)] hover:underline">Privacy notice</Link>
          <Link href="/agents.md" className="hover:text-[var(--text)] hover:underline">For agents</Link>
        </nav>

        <details className="mt-3 text-xs text-[var(--muted)]">
          <summary className="cursor-pointer text-center focus-visible:outline-2 focus-visible:outline-[var(--accent)]">
            What an agent should do here
          </summary>
          <p className="mt-2 leading-relaxed">
            An agent acting on this tenant needs a session issued to a signed-in
            human. Once it has one, it may read what that human may read and draft
            work for them to review. It may not approve, lock or export a payroll
            run - those are maker-checker actions reserved for a human holding the
            approving role. The full rules are at{' '}
            <Link href="/agents.md" className="underline">/agents.md</Link>, and the API conventions at{' '}
            <Link href="/llms.txt" className="underline">/llms.txt</Link>.
          </p>
        </details>
      </section>
    </main>
  );
}
