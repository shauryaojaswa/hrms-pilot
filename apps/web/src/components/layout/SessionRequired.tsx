import Link from 'next/link';

/**
 * What an unauthenticated reader sees at a route that belongs to the product.
 *
 * Without this, an agent - or a person who followed a link, or a crawler -
 * gets the client component's loading placeholder: a few characters of text
 * that describe nothing. That is the worst possible answer, because the route
 * is real and the reason it is empty is simply that no one is signed in.
 *
 * So say what the route is, say that it needs a session, and say how to get
 * one. The text is server-rendered, so it is there whether or not any
 * JavaScript runs.
 */
const DESCRIPTIONS: Record<string, { title: string; body: string }> = {
  '/reports/documents': {
    title: 'Missing documents report',
    body:
      'A live report of which employees are missing which required documents, or hold unverified, rejected, expired or withdrawn documents. It compares the company’s document checklist against the employees and the documents on file each time it runs, with Excel, PDF and CSV downloads.',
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
      'What statutory payment or filing is due, when it is due, and whether it has been filed: provident fund, employees\u2019 state insurance, professional tax, tax deducted at source and the labour welfare fund.',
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
      'The tenant\u2019s departments, designations, legal entities, work locations and shifts - the structure payroll is organised around.',
  },
  '/admin': {
    title: 'Tenant administration',
    body:
      'Roles, users and the tenant\u2019s effective-dated payroll configuration.',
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
    <main
      style={{ maxWidth: '52rem', margin: '0 auto', padding: '3rem 1.5rem', lineHeight: 1.6 }}
    >
      <h1>{entry.title}</h1>

      <p>{entry.body}</p>

      <p>
        <strong>This screen needs a signed-in session.</strong> hrlance is a payroll
        system of record: every request is resolved to one tenant from the
        session it arrives with, and PostgreSQL row-level security enforces the
        separation again at the data layer. There is no header a caller can use
        to reach another tenant’s rows, which is why there is no
        anonymous view of this page.
      </p>

      <p>
        Sign in with the work account your administrator gave you:{' '}
        <Link href="/login">/login</Link>. If you do not have one, ask the
        administrator of your tenant - there is no self-service signup, because
        a payroll tenant is provisioned with its own legal entity and statutory
        configuration.
      </p>

      <h2>What an agent should do here</h2>
      <p>
        An agent acting on this tenant needs a session issued to a signed-in
        human. Once it has one, it may read what that human may read and draft
        work for them to review. It may not approve, lock or export a payroll
        run - those are maker-checker actions reserved for a human holding the
        approving role. The full rules are at{' '}
        <Link href="/agents.md">/agents.md</Link>, and the API conventions at{' '}
        <Link href="/llms.txt">/llms.txt</Link>.
      </p>

      <h2>Other pages</h2>
      <ul>
        <li>
          <Link href="/about">About</Link> - what this product is
        </li>
        <li>
          <Link href="/contact">Contact</Link> - how to reach a human
        </li>
        <li>
          <Link href="/privacy">Privacy notice</Link> - what is stored and why
        </li>
      </ul>
    </main>
  );
}
