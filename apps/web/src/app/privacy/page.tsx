/**
 * The public privacy notice.
 *
 * The TENANT's privacy console (notices, consents, data-subject requests) is
 * tenant data and lives at /privacy/console behind the session. This page is
 * the NOTICE a person or an agent can read without an account: what the
 * product stores, why, and where to go to exercise a right.
 */
const SITE = process.env.NEXT_PUBLIC_SITE_URL ?? 'https://d2fra7jilxrhj8.cloudfront.net';

export default function PrivacyPage() {
  return (
    <main style={{ maxWidth: '52rem', margin: '0 auto', padding: '3rem 1.5rem', lineHeight: 1.6 }}>
      <h1>Privacy notice</h1>

      <p>
        HRMS processes the personal data of employees on behalf of the
        employer that operates the tenant. The employer is the data fiduciary
        under the Digital Personal Data Protection Act, 2023; this platform is
        the processor that keeps that data, computes payroll from it and shows
        it to the people who are entitled to see it.
      </p>

      <h2>What is stored</h2>
      <ul>
        <li>
          <strong>Identity and employment.</strong> Employee code, name, date of
          joining, status, work location, department and designation.
        </li>
        <li>
          <strong>Payroll inputs.</strong> Salary structures and their
          components with an effective-from date, and the attendance rows a
          run is prorated against.
        </li>
        <li>
          <strong>Statutory identifiers, encrypted.</strong> PAN, UAN, ESIC
          insurance number and Aadhaar reference are encrypted at rest with
          AES-256-GCM under a key held in a secrets manager, and the key never
          reaches the database, the logs or the repository.
        </li>
        <li>
          <strong>Payroll output.</strong> The computed statements, the payslips
          and the frozen input snapshot each run was computed from.
        </li>
        <li>
          <strong>Leave, tax declarations and consent records.</strong>
        </li>
        <li>
          <strong>An audit trail.</strong> Who did what, when, and the entries
          are hash-chained, so an edit or a deletion breaks the chain visibly.
        </li>
      </ul>

      <h2>What is never stored</h2>
      <ul>
        <li>
          <strong>No credentials of the platform&apos;s own users in the
          application database.</strong> Sign-in is handled by the hosted
          identity provider; the platform stores a session id, not a password.
        </li>
        <li>
          <strong>No statutory identifiers in plain text.</strong> They are
          encrypted, and the key is not in the database.
        </li>
        <li>
          <strong>No cross-tenant visibility.</strong> Every tenant table
          carries row-level security, and the isolation is proved by a test
          that shows one tenant can neither see, count nor reach another
          tenant&apos;s rows.
        </li>
      </ul>

      <h2>Where the data lives</h2>
      <p>
        Payroll data is stored in India, in the Mumbai region (ap-south-1), in
        an encrypted database that is reachable only from inside the
        deployment&apos;s own network. It is not sent to any third-party
        service by this application.
      </p>

      <h2>How long it is kept</h2>
      <p>
        Payroll records are retained for as long as the employer needs them for
        statutory filing and audit - eight years from the end of the
        accounting year under the Income-tax Act for payroll records, and the
        statutory limitation period for disputes. Retention is set by the
        employer, not by this platform.
      </p>

      <h2>Your rights</h2>
      <p>
        An employee asks their employer, and the employer uses the tenant
        console at <a href="/privacy/console">/privacy/console</a> to record the
        notice version a person consented to, to withdraw a consent, or to
        raise and resolve a request to access, correct or erase their data.
        A withdrawal or an erasure is recorded with its reason and the
        resolution, in the audit trail.
      </p>

      <h2>Contact</h2>
      <p>
        Questions about this notice go to the platform owner at{' '}
        <a href="mailto:privacy@hrhq.example">privacy@hrhq.example</a>, or to
        the employer who operates the tenant you belong to.
      </p>

      <h2>Other pages</h2>
      <ul>
        <li>
          <a href="/about">About</a>
        </li>
        <li>
          <a href="/contact">Contact</a>
        </li>
        <li>
          <a href="/llms.txt">Agent guide (llms.txt)</a>
        </li>
      </ul>
    </main>
  );
}
